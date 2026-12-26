import Foundation
import RemiPush
import SQLite3
import RemiUI
import Testing
@testable import RemiKit

struct PairedNotificationTests {
    private static func withIdentityContext(
        createIdentity: Bool = true,
        _ body: @MainActor (OwnedIdentityContext, ClientIdentity?) async throws -> Void
    ) async throws {
        let (context, identity) = try await OwnedBlockingWork.runKeychain {
            let context = try OwnedIdentityContext()
            do {
                let identity = createIdentity ? try context.store.loadOrCreate() : nil
                return (context, identity)
            } catch {
                try? context.cleanup()
                throw error
            }
        }
        do {
            try await body(context, identity)
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
        } catch {
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
            throw error
        }
    }

    @MainActor @Test func preferencesSurviveCoordinatorRestart() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            let defaults = try #require(UserDefaults(suiteName: suite))
            defer { defaults.removePersistentDomain(forName: suite) }
            defaults.set(false, forKey: NativeNotificationPreferences.questionsKey)
            defaults.set(true, forKey: NativeNotificationPreferences.turnCompleteKey)
            let first = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [])
            first.activate()
            #expect(first.store?.notificationPreferences == .init(questions: false, turnComplete: true))
            defaults.set(true, forKey: NativeNotificationPreferences.questionsKey)
            defaults.set(false, forKey: NativeNotificationPreferences.turnCompleteKey)
            defaults.set(false, forKey: NativeNotificationPreferences.usageWarningKey)
            first.notificationPreferencesDidChange()
            #expect(first.store?.notificationPreferences == .init(usageWarning: false))
            first.background()
            let restored = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [])
            restored.activate()
            #expect(restored.store?.notificationPreferences == .init(usageWarning: false))
            restored.background()
        }
    }

    @MainActor @Test func anEmptyForegroundSceneRequestsItsTokenWithoutWaitingForTheFirstHost() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [])
            coordinator.activate()
            #expect(coordinator.ownedPushRegistrationRequestCount == 1)
            coordinator.activate()
            #expect(coordinator.ownedPushRegistrationRequestCount == 1)
            coordinator.background()
        }
    }

    @MainActor @Test func offlineRestoredProfilesRemoveNotificationAuthorityBeforeNetworkWork() async throws {
        try await Self.withIdentityContext { context, loaded in
            let identity = try #require(loaded), machine = ClientIdentity().publicKeyRaw
            let room = RelayCrypto.room(machine), generation = try context.push.generation()
            func install() throws {
                try context.push.commitNotificationMachine(room: room, machinePublicKey: machine, origin: "https://relay.example",
                    relayURL: "wss://relay.example", authority: identity.pushAuthority, generation: generation)
            }
            try install()
            let endpoint = MachineEndpoint(host: "review.example", port: 18790, expectedPublicKey: machine.base64EncodedString())
            let profile = MachineRouteProfile(machineID: RelayCrypto.hex(room), routes: [endpoint],
                connectionPreference: .localOnly, machinePublicKey: RelayCrypto.b64(machine))
            let store = MachineStore(profiles: [profile], identity: identity, clientVersion: "owned-offline-revoke",
                clientId: UUID().uuidString.lowercased(), pushStore: context.push)
            #expect(store.machines[0].machineID != RelayCrypto.hex(room))
            #expect(await store.revokePairedNotifications(on: endpoint) == false)
            #expect(try context.push.notificationMachines().isEmpty)
            try install()
            #expect(store.removeMachine(endpoint))
            #expect(try context.push.notificationMachines().isEmpty)
        }
    }

    @MainActor @Test func revokeIntentSurvivesCoordinatorRecreation() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: closedLoopbackPort)
            let first = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [endpoint])
            first.revoke(on: endpoint)
            #expect(first.isDisabled(on: endpoint))
            let restored = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [endpoint])
            #expect(restored.isDisabled(on: endpoint))
            await Task.yield()
        }
    }

    @Test func versionFiveMigrationPreservesFullRelayTrust() async throws {
        try await OwnedBlockingWork.runKeychain {
            let context = try OwnedIdentityContext(); defer { try? context.cleanup() }
            let identity = try context.store.loadOrCreate(), machine = ClientIdentity().publicKeyRaw
            let room = RelayCrypto.room(machine), generation = try context.push.generation()
            try context.push.commitMachine(room: room, machinePublicKey: machine, origin: "https://relay.example",
                relayURL: "wss://relay.example", authority: identity.pushAuthority, generation: generation)
            let file = context.directory.appendingPathComponent("public.sqlite")
            var database: OpaquePointer?
            try #require(sqlite3_open(file.path, &database) == SQLITE_OK)
            defer { sqlite3_close(database) }
            try #require(sqlite3_exec(database, "ALTER TABLE machine_trust DROP COLUMN notification_relay_url; PRAGMA user_version=5", nil, nil, nil) == SQLITE_OK)
            let reopened = try RemiPushStore.ownedTestStore(file: file,
                service: "live.yooz.remi.tests.migration.\(UUID().uuidString)", account: UUID().uuidString)
            #expect(try reopened.authority() == identity.pushAuthority)
            #expect(try reopened.generation() == generation)
            #expect(try reopened.completedMachines().count == 1)
            #expect(try reopened.machine(room: room)?.notificationOnly == false)
        }
    }

    @Test func notificationOnlyTrustCannotRestoreAForegroundRelayRoute() async throws {
        try await OwnedBlockingWork.runKeychain {
            let context = try OwnedIdentityContext(); defer { try? context.cleanup() }
            let identity = try context.store.loadOrCreate(), machine = ClientIdentity().publicKeyRaw
            let room = RelayCrypto.room(machine), generation = try context.push.generation()
            try context.push.commitNotificationMachine(room: room, machinePublicKey: machine, origin: "https://relay.example",
                relayURL: "wss://relay.example", authority: identity.pushAuthority, generation: generation)
            #expect(try context.push.machine(room: room)?.notificationOnly == true)
            #expect(try context.push.completedMachines().isEmpty)
            #expect(try context.push.notificationMachines().count == 1)
            try context.push.commitMachine(room: room, machinePublicKey: machine, origin: "https://relay.example",
                relayURL: "wss://relay.example", authority: identity.pushAuthority, generation: generation)
            try context.push.commitNotificationMachine(room: room, machinePublicKey: machine, origin: "https://relay.example",
                relayURL: "wss://relay.example", authority: identity.pushAuthority, generation: generation)
            #expect(try context.push.machine(room: room)?.notificationOnly == false)
            #expect(try context.push.completedMachines().count == 1)
            #expect(throws: (any Error).self) {
                try context.push.commitNotificationMachine(room: room, machinePublicKey: machine, origin: "https://other.example",
                    relayURL: "wss://other.example", authority: identity.pushAuthority, generation: generation)
            }
        }
    }

    @Test func relayRegistrationResponsesMapToTheirHostSteps() {
        #expect(PairedNotificationState.pushRegistration(success: true, error: nil) == .registered)
        #expect(PairedNotificationState.pushRegistration(success: false, error: "RENEWAL_REQUIRED") == .renewalRequired)
        // hub-relay.ts answers UNSUPPORTED when `remi serve --relay` has no REMI_PUSH_SECRET.
        #expect(PairedNotificationState.pushRegistration(success: false, error: "UNSUPPORTED") == .hostSetupRequired)
        #expect(PairedNotificationState.pushRegistration(success: false, error: "INVALID_SUBSCRIPTION") == .failed)
        #expect(PairedNotificationState.pushRegistration(success: false, error: nil) == .failed)
    }

    @Test func hostSetupAndUnsupportedWaitForANewConnectionOrAnExplicitRetry() {
        let start = Date(timeIntervalSince1970: 1_000_000), connection = 1
        for state in [PairedNotificationState.hostSetupRequired, .unsupported] {
            var policy = PairedNotificationRetryPolicy()
            #expect(policy.shouldAttempt(host: "studio", state: state, admission: connection, now: start))
            policy.record(host: "studio", state: state, admission: connection, now: start)
            for minutes in [1.0, 15.0, 60.0, 1_440.0] {
                #expect(!policy.shouldAttempt(host: "studio", state: state, admission: connection,
                                              now: start.addingTimeInterval(minutes * 60)), "\(state) retried after \(minutes) minutes")
            }
            #expect(policy.shouldAttempt(host: "studio", state: state, admission: connection + 1, now: start.addingTimeInterval(1)),
                    "A new authenticated admission tries again")
            #expect(policy.shouldAttempt(host: "laptop", state: state, admission: connection, now: start))
            policy.reset(host: "studio")
            #expect(policy.shouldAttempt(host: "studio", state: state, admission: connection, now: start.addingTimeInterval(1)),
                    "An explicit Retry tries again")
            policy.record(host: "studio", state: state, admission: connection, now: start)
            policy.resetAll()
            #expect(policy.shouldAttempt(host: "studio", state: state, admission: connection, now: start.addingTimeInterval(1)),
                    "A token or preference change tries again")
        }
    }

    @Test func failedRegistrationsBackOffAndRegisteredOnesRenewSlowly() {
        let start = Date(timeIntervalSince1970: 1_000_000), connection = 1
        var policy = PairedNotificationRetryPolicy()
        var now = start
        for delay in [60.0, 120, 240, 480, 900, 900] {
            policy.record(host: "studio", state: .failed, admission: connection, now: now)
            #expect(!policy.shouldAttempt(host: "studio", state: .failed, admission: connection, now: now.addingTimeInterval(delay - 1)))
            #expect(policy.shouldAttempt(host: "studio", state: .failed, admission: connection, now: now.addingTimeInterval(delay)))
            now = now.addingTimeInterval(delay)
        }
        policy.record(host: "studio", state: .registered, admission: connection, now: now)
        #expect(!policy.shouldAttempt(host: "studio", state: .registered, admission: connection, now: now.addingTimeInterval(14 * 60)))
        #expect(policy.shouldAttempt(host: "studio", state: .registered, admission: connection, now: now.addingTimeInterval(15 * 60)))
        policy.record(host: "studio", state: .failed, admission: connection, now: now)
        #expect(policy.shouldAttempt(host: "studio", state: .failed, admission: connection, now: now.addingTimeInterval(60)),
                "A success resets the failure backoff")
        for state in [PairedNotificationState.renewalRequired, .registering] {
            #expect(!PairedNotificationRetryPolicy().shouldAttempt(host: "new", state: state, admission: connection, now: now))
        }
    }

    @MainActor @Test func preferencesStatusSummaryNamesTheActionForEachState() {
        #expect(PairedNotificationState.hostSetupRequired.guidance == "Run remi serve --relay with REMI_PUSH_SECRET on host")
        #expect(PairedNotificationState.unsupported.guidance == "Connect to remi serve (hub port), not a standalone session port")
        #expect(PairedNotificationState.failed.guidance != nil && PairedNotificationState.renewalRequired.guidance != nil)
        for state in [PairedNotificationState.registered, .registering, .disabled] { #expect(state.guidance == nil) }
        let retrying = [PairedNotificationState.hostSetupRequired, .failed, .renewalRequired].filter(\.offersRetry)
        #expect(retrying == [.hostSetupRequired, .failed, .renewalRequired])
        let quiet = [PairedNotificationState.unsupported, .registered, .registering, .disabled].filter(\.offersRetry)
        #expect(quiet.isEmpty)
        #expect(PairedNotificationControls.enableTitle(for: .hostSetupRequired) == "Retry notifications")
        #expect(PairedNotificationControls.enableTitle(for: .failed) == "Retry notifications")
        #expect(PairedNotificationControls.enableTitle(for: .renewalRequired) == "Continue notifications")
        #expect(PairedNotificationControls.enableTitle(for: nil) == "Enable notifications")
        #expect(PairedNotificationControls.enableTitle(for: .disabled) == "Enable notifications")
        // An unregistered or revoked machine is offered Enable, like the Retry states.
        for state in [nil, PairedNotificationState.disabled, .hostSetupRequired, .failed, .renewalRequired, .unsupported] {
            #expect(PairedNotificationControls.showsEnable(for: state), "\(String(describing: state)) has no Enable action")
        }
        #expect(!PairedNotificationControls.showsEnable(for: .registered))
        #expect(PairedNotificationControls.enableSystemImage(for: nil) == "bell.badge")
        #expect(PairedNotificationControls.enableSystemImage(for: .failed) == "arrow.clockwise")
        let revokedConnected = PairedNotificationControls.enableDisabled(for: .disabled, busy: false, connected: true)
        let offline = PairedNotificationControls.enableDisabled(for: nil, busy: false, connected: false)
        let running = PairedNotificationControls.enableDisabled(for: .registering, busy: false, connected: true)
        #expect(revokedConnected == false, "A connected revoked machine can be enabled")
        #expect(offline && running)
        #expect(PairedNotificationStatusLabel.systemImage(for: .registered) == "checkmark.circle.fill")
        #expect(PairedNotificationStatusLabel.systemImage(for: .hostSetupRequired) == "exclamationmark.triangle.fill")
    }

    @MainActor @Test func grantedPermissionRequestsTheDeviceTokenAtOnce() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [])
            coordinator.notificationAuthorizationGranted()
            #expect(coordinator.ownedPushRegistrationRequestCount == 0, "A background coordinator does not register")
            coordinator.activate()
            #expect(coordinator.ownedPushRegistrationRequestCount == 1)
            coordinator.notificationAuthorizationGranted()
            #expect(coordinator.ownedPushRegistrationRequestCount == 2, "The 30-second throttle does not delay a new grant")
            coordinator.background()
        }
    }

    /// A socket that reconnects inside the same `RemiConnection` keeps its connection
    /// generation, so the coordinator's backoff follows the store's admission epoch: a
    /// host parked as `.unsupported` is tried again only after a new admission.
    @MainActor @Test func parkedHostRetriesAfterAReconnectOnTheSameConnection() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: 28_931)
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [endpoint],
                ownedNotificationAuthorization: true, ownedAPNsEnvironment: "sandbox")
            let store = try #require(coordinator.store)
            store.ownedSuppressConnectionStart = true
            coordinator.activate()
            defer { coordinator.background() }
            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))
            let generation = try #require(store.connectionGenerations[endpoint])
            @MainActor func wait(_ label: String, until condition: @MainActor () -> Bool) async throws {
                let deadline = ContinuousClock.now.advanced(by: .seconds(10))
                while !condition() {
                    guard .now < deadline else { Issue.record("Timed out: \(label)"); throw RemiPushError.unavailable }
                    try await Task.sleep(for: .milliseconds(20))
                }
            }

            // First admission: a session-port host without the notifications capability.
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            let first = try #require(store.notificationAdmissionEpoch(for: endpoint))
            try await wait("first registration") { store.pairedNotificationState(for: endpoint) == .unsupported }
            #expect(store.ownedPairedNotificationAttemptCount == 1)

            // The refresh polls every three seconds; the parked host is not tried again.
            try await Task.sleep(for: .seconds(4))
            #expect(store.ownedPairedNotificationAttemptCount == 1, "A parked host retried on the same admission")
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            #expect(store.notificationAdmissionEpoch(for: endpoint) == first, "A repeated hello_ack is not a new admission")

            // The socket drops and reconnects on the same connection and generation.
            store.receive(.retrying(attempt: 1, delaySeconds: 1), from: endpoint, generation: generation)
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            #expect(store.connectionGenerations[endpoint] == generation, "The reconnect kept the connection generation")
            let second = try #require(store.notificationAdmissionEpoch(for: endpoint))
            #expect(second != first)
            try await wait("retry after the reconnect") { store.ownedPairedNotificationAttemptCount == 2 }
            #expect(store.pairedNotificationState(for: endpoint) == .unsupported)
        }
    }

    /// The OS repeats an unchanged token, and the preferences sheet an unchanged
    /// snapshot; neither is a change, so neither resets backoff or re-registers.
    @MainActor @Test func repeatedTokensAndPreferencesAreNotChanges() {
        let store = MachineStore(endpoints: [], identity: ClientIdentity(), clientVersion: "test", clientId: "owned")
        let token = Data(repeating: 0xab, count: 32)
        #expect(store.updateRelayPushToken(token, environment: "sandbox"))
        #expect(!store.updateRelayPushToken(token, environment: "sandbox"))
        #expect(store.updateRelayPushToken(token, environment: "production"), "A new environment is a change")
        #expect(store.updateRelayPushToken(Data(repeating: 0xcd, count: 32), environment: "production"))
        #expect(!store.updateRelayPushToken(Data(), environment: "production"), "A refused token is not a change")
        #expect(!store.updateNotificationPreferences(store.notificationPreferences))
        let changed = NativeNotificationPreferences(questions: !store.notificationPreferences.questions,
                                                    turnComplete: store.notificationPreferences.turnComplete)
        #expect(store.updateNotificationPreferences(changed))
        #expect(!store.updateNotificationPreferences(changed))
    }

    /// After Revoke removes a machine's push trust, an explicit relay Enable without an
    /// authenticated socket reconnects and commits trust again only when that socket
    /// reaches `.connected` (after `hello_ack`), never at READY, and never on a stale
    /// socket generation.
    @MainActor @Test func relayEnableCommitsTrustOnlyAtItsSocketsAuthenticatedAdmission() async throws {
        try await Self.withIdentityContext { context, identity in
            let identity = try #require(identity)
            let machineKey = ClientIdentity().publicKeyRaw
            let pin = try RelayMachinePin(relayURL: "wss://127.0.0.1:28932", machinePublicKey: RelayCrypto.b64(machineKey))
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: 28_932, relayPin: pin)
            let room = RelayCrypto.room(machineKey)
            let store = MachineStore(endpoints: [endpoint], identity: identity, clientVersion: "test",
                clientId: "owned", pushStore: context.push)
            store.ownedSuppressConnectionStart = true
            // Start from a trusted machine, then Revoke: the trust is gone before any Enable.
            try context.push.commitMachine(room: room, machinePublicKey: machineKey, origin: "https://127.0.0.1:28932",
                relayURL: pin.relayURL, authority: identity.pushAuthority, generation: try context.push.generation())
            #expect(try context.push.machine(room: room) != nil)
            store.start()
            defer { store.stop() }
            #expect(store.updateRelayPushToken(Data(repeating: 0xab, count: 32), environment: "sandbox"))
            let stale = try #require(store.connectionGenerations[endpoint])
            #expect(await store.revokePairedNotifications(on: endpoint) == false, "No running relay confirms it")
            #expect(try context.push.machine(room: room) == nil, "Revoke removed the trust")
            #expect(store.pairedNotificationState(for: endpoint) == .disabled)

            await store.enableRelayNotifications(on: endpoint)
            let fresh = try #require(store.connectionGenerations[endpoint])
            #expect(fresh != stale, "Enable reconnects a route with no authenticated socket")
            #expect(try context.push.machine(room: room) == nil, "No trust before the socket is admitted")

            // The original regression: relay READY arrives before the application Hello
            // (`hello_ack`, then `.connected`) and must not commit trust on its own.
            store.receive(.relayReady, from: endpoint, generation: fresh)
            try await Task.sleep(for: .milliseconds(200))
            #expect(try context.push.machine(room: room) == nil, "READY before hello_ack committed trust")

            store.receive(.connected(sessionId: nil), from: endpoint, generation: stale)
            try await Task.sleep(for: .milliseconds(200))
            #expect(try context.push.machine(room: room) == nil, "A stale socket's admission does not commit trust")

            store.receive(.connected(sessionId: nil), from: endpoint, generation: fresh)
            let deadline = ContinuousClock.now.advanced(by: .seconds(10))
            while try context.push.machine(room: room) == nil {
                try #require(.now < deadline, "The admitted socket never committed trust")
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(try context.push.machine(room: room)?.notificationOnly == false)
        }
    }

    /// A relay store on its own port with a connected, admitted, never-started socket.
    @MainActor private static func admittedRelayStore(
        _ context: OwnedIdentityContext, identity: ClientIdentity, port: Int
    ) throws -> (store: MachineStore, endpoint: MachineEndpoint, room: Data) {
        let machineKey = ClientIdentity().publicKeyRaw
        let pin = try RelayMachinePin(relayURL: "wss://127.0.0.1:\(port)", machinePublicKey: RelayCrypto.b64(machineKey))
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: port, relayPin: pin)
        let store = MachineStore(endpoints: [endpoint], identity: identity, clientVersion: "test",
            clientId: "owned", pushStore: context.push)
        store.ownedSuppressConnectionStart = true
        store.start()
        #expect(store.updateRelayPushToken(Data(repeating: 0xab, count: 32), environment: "sandbox"))
        let generation = try #require(store.connectionGenerations[endpoint])
        store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
        return (store, endpoint, RelayCrypto.room(machineKey))
    }

    @MainActor private static func wait(_ label: String, until condition: @MainActor () throws -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while try !condition() {
            guard .now < deadline else { Issue.record("Timed out: \(label)"); throw RemiPushError.unavailable }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    /// Revoke clears the machine's attempt, which wakes an Enable queued behind it. That
    /// Enable was made before the Revoke and must not reinstall the trust it removed.
    @MainActor @Test func aQueuedEnableCannotUndoRevoke() async throws {
        try await Self.withIdentityContext { context, identity in
            let (store, endpoint, room) = try Self.admittedRelayStore(context, identity: try #require(identity), port: 28_933)
            defer { store.ownedBeforeRelayRegisterExchange = nil; store.stop() }
            let probe = RelayRegisterProbe()
            store.ownedBeforeRelayRegisterExchange = { request in
                probe.requests.append(request)
                // Hold the first registration in flight, as a slow relay would.
                if probe.requests.count == 1 { while !probe.released { try? await Task.sleep(for: .milliseconds(10)) } }
            }
            let first = Task { await store.ensurePushSubscription(for: endpoint, waitForInFlight: true) }
            try await Self.wait("first registration in flight") { probe.requests.count == 1 }
            #expect(try context.push.machine(room: room) != nil)

            let queued = Task { await store.enableRelayNotifications(on: endpoint) }
            try await Task.sleep(for: .milliseconds(200))
            #expect(probe.requests.count == 1, "The explicit Enable waits for the registration in flight")
            #expect(await store.revokePairedNotifications(on: endpoint) == false, "No running relay confirms it")
            await queued.value
            probe.released = true
            await first.value

            #expect(try context.push.machine(room: room) == nil, "The queued Enable reinstalled trust after Revoke")
            #expect(probe.requests.count == 1, "The queued Enable registered after Revoke")
            #expect(store.pairedNotificationState(for: endpoint) == .disabled)
        }
    }

    /// An explicit Continue (`renewExpired`) whose request never reached the channel,
    /// because a newer token superseded it first, hands that intent to the queued
    /// follow-up instead of consuming it.
    @MainActor @Test func renewalIntentSurvivesARequestThatNeverReachedTheChannel() async throws {
        try await Self.withIdentityContext { context, identity in
            let (store, endpoint, _) = try Self.admittedRelayStore(context, identity: try #require(identity), port: 28_934)
            defer { store.ownedBeforeRelayRegisterExchange = nil; store.stop() }
            let probe = RelayRegisterProbe()
            let newer = Data(repeating: 0xcd, count: 32)
            store.ownedBeforeRelayRegisterExchange = { [weak store] request in
                probe.requests.append(request)
                if probe.requests.count == 1 { _ = store?.updateRelayPushToken(newer, environment: "sandbox") }
            }
            await store.ensurePushSubscription(for: endpoint, continueAfterInactivity: true, waitForInFlight: true)
            try await Self.wait("the token's follow-up registration") { probe.requests.count == 2 }
            #expect(probe.requests[0].renewExpired == true)
            #expect(probe.requests[1].token == RelayCrypto.hex(newer))
            #expect(probe.requests[1].renewExpired == true, "The follow-up dropped the explicit Continue")
        }
    }

    /// Forget clears an explicit Continue that no request carried yet, so pairing the same
    /// endpoint again never sends `renewExpired` from an automatic registration.
    @MainActor @Test func forgetClearsAnUnsentRenewalIntent() async throws {
        try await Self.withIdentityContext { context, identity in
            let (store, endpoint, _) = try Self.admittedRelayStore(context, identity: try #require(identity), port: 28_936)
            defer { store.ownedBeforeRelayRegisterExchange = nil; store.stop() }
            let probe = RelayRegisterProbe()
            // A newer token refuses the first request before the channel, so the Continue
            // stays unsent; Forget lands while it is still pending.
            store.ownedBeforeRelayRegisterExchange = { [weak store] request in
                probe.requests.append(request)
                guard probe.requests.count == 1 else { return }
                _ = store?.updateRelayPushToken(Data(repeating: 0xcd, count: 32), environment: "sandbox")
                store?.removeMachine(endpoint)
            }
            await store.ensurePushSubscription(for: endpoint, continueAfterInactivity: true, waitForInFlight: true)
            #expect(probe.requests.first?.renewExpired == true)
            try await Task.sleep(for: .milliseconds(200))
            #expect(probe.requests.count == 1, "A forgotten machine registered again")

            // Pairing the same endpoint again registers automatically without `renewExpired`.
            store.addMachine(endpoint)
            let generation = try #require(store.connectionGenerations[endpoint])
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            await store.ensurePushSubscription(for: endpoint, waitForInFlight: true)
            try await Self.wait("the re-paired registration") { probe.requests.count >= 2 }
            #expect(probe.requests.dropFirst().allSatisfy { $0.renewExpired != true },
                    "An automatic registration after Forget sent renewExpired")
        }
    }

    /// Enable and the APNs callback share one change-aware token update. When Enable
    /// installs a new token first, it resets the backoff of parked hosts; the callback
    /// that follows sees an unchanged token and has nothing to reset.
    @MainActor @Test func enableInstallingANewTokenResetsParkedHosts() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: 28_935)
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [endpoint],
                ownedNotificationAuthorization: true, ownedAPNsEnvironment: "sandbox")
            let store = try #require(coordinator.store)
            store.ownedSuppressConnectionStart = true
            coordinator.activate()
            defer { coordinator.background() }
            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))
            let generation = try #require(store.connectionGenerations[endpoint])
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            try await Self.wait("first registration") { store.pairedNotificationState(for: endpoint) == .unsupported }
            #expect(store.ownedPairedNotificationAttemptCount == 1)

            // Enable's path installs a new token: the parked host is tried again.
            let token = Data(repeating: 0xcd, count: 32)
            #expect(coordinator.installPushToken(token, environment: "sandbox", on: store))
            try await Self.wait("retry after the new token") { store.ownedPairedNotificationAttemptCount == 2 }
            // The APNs callback for the same token is not a change.
            #expect(!coordinator.installPushToken(token, environment: "sandbox", on: store))

            // Both entry points route through that helper; no caller ignores its result.
            let source = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent()
                .deletingLastPathComponent().deletingLastPathComponent()
                .appending(path: "Sources/RemiKit/Notifications/NativeRelayNotifications.swift"), encoding: .utf8)
            #expect(source.components(separatedBy: "updateRelayPushToken(").count == 2,
                    "Only installPushToken calls updateRelayPushToken")
            #expect(source.components(separatedBy: "self.installPushToken(token, environment: environment, on: current)").count == 3,
                    "Enable and the APNs callback both use installPushToken")
        }
    }

    /// A coordinator whose store holds one relay route on an admitted, never-started socket,
    /// with the token accepted. `authorized` is the OS permission its refresh reads; with
    /// `enabled`, push trust is committed and the route's relay registration is restored, so
    /// the store's own token, preference and READY refreshes apply to it.
    @MainActor private static func relayCoordinator(
        _ context: OwnedIdentityContext, identity: ClientIdentity, port: Int, suite: String,
        authorized: Bool, enabled: Bool
    ) throws -> (coordinator: NativeRelayNotifications, store: MachineStore, endpoint: MachineEndpoint, generation: UUID) {
        let machineKey = ClientIdentity().publicKeyRaw
        let pin = try RelayMachinePin(relayURL: "wss://127.0.0.1:\(port)", machinePublicKey: RelayCrypto.b64(machineKey))
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: port, relayPin: pin)
        if enabled {
            try context.push.commitMachine(room: RelayCrypto.room(machineKey), machinePublicKey: machineKey,
                origin: "https://127.0.0.1:\(port)", relayURL: pin.relayURL, authority: identity.pushAuthority,
                generation: try context.push.generation())
        }
        let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
            defaultsSuite: suite, ownedForegroundEndpoints: [endpoint],
            ownedNotificationAuthorization: authorized, ownedAPNsEnvironment: "sandbox")
        let store = try #require(coordinator.store)
        store.ownedSuppressConnectionStart = true
        if enabled { #expect(store.restoreRelayNotificationIntent(on: endpoint)) }
        coordinator.activate()
        let generation = try #require(store.connectionGenerations[endpoint])
        return (coordinator, store, endpoint, generation)
    }

    /// The Preferences sheet asks APNs for a token right after the OS grants permission,
    /// without an Enable running. A failure from that path, or a token whose signed APNs
    /// environment cannot be resolved, is published for the sheet's Retry instead of being
    /// dropped, and only a token from APNs clears it (CP-FINAL).
    @MainActor @Test func apnsRegistrationIssueIsPublishedOutsideAnExplicitEnable() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [],
                ownedNotificationAuthorization: true, ownedAPNsEnvironment: "sandbox")
            coordinator.activate()
            defer { coordinator.background() }

            coordinator.notificationAuthorizationGranted()
            #expect(!coordinator.enabling)
            coordinator.pushRegistrationFailed()
            #expect(coordinator.registrationIssue == NativeRelayNotifications.registrationFailed)
            #expect(coordinator.notice == nil, "The automatic path raises no banner")

            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))
            #expect(coordinator.registrationIssue == nil, "A token clears the failure")

            coordinator.ownedAPNsEnvironmentUnavailable = true
            let requests = coordinator.ownedPushRegistrationRequestCount
            coordinator.retryAPNsRegistration()
            #expect(coordinator.ownedPushRegistrationRequestCount == requests + 1, "Retry asks APNs again at once")
            try await Self.wait("the missing signed environment") {
                coordinator.registrationIssue == NativeRelayNotifications.signedEnvironmentUnavailable
            }
            #expect(coordinator.notice == nil)

            coordinator.ownedAPNsEnvironmentUnavailable = false
            coordinator.retryAPNsRegistration()
            try await Task.sleep(for: .milliseconds(200))
            #expect(coordinator.registrationIssue == NativeRelayNotifications.signedEnvironmentUnavailable,
                    "Replaying the cached token is not an APNs success")
            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))
            #expect(coordinator.registrationIssue == nil, "The APNs callback clears the issue")
            try await Task.sleep(for: .milliseconds(200))
            #expect(coordinator.registrationIssue == nil, "A resolved environment does not publish the issue again")
        }
    }

    /// Retry and foreground activation replay the cached token. Neither is APNs confirming a
    /// registration, so a failure stays visible until the APNs success callback arrives.
    @MainActor @Test func aReplayedCachedTokenKeepsTheRegistrationIssue() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [],
                ownedNotificationAuthorization: true, ownedAPNsEnvironment: "sandbox")
            coordinator.activate()
            defer { coordinator.background() }
            let token = Data(repeating: 0xab, count: 32)
            coordinator.acceptPushToken(token)
            coordinator.pushRegistrationFailed()
            #expect(coordinator.registrationIssue == NativeRelayNotifications.registrationFailed)

            coordinator.retryAPNsRegistration()
            #expect(coordinator.registrationIssue == NativeRelayNotifications.registrationFailed, "Retry cleared it")
            coordinator.notificationAuthorizationGranted()
            #expect(coordinator.registrationIssue == NativeRelayNotifications.registrationFailed, "A grant cleared it")
            coordinator.background()
            coordinator.activate()
            try await Task.sleep(for: .milliseconds(200))
            #expect(coordinator.registrationIssue == NativeRelayNotifications.registrationFailed,
                    "Foreground activation cleared it")

            coordinator.acceptPushToken(token)
            #expect(coordinator.registrationIssue == nil, "The APNs success callback clears it")
        }
    }

    /// Backgrounding forgets the cached OS permission: the person may revoke it in Settings
    /// meanwhile, and a relay refresh admitted on return, before the fresh read lands, would
    /// otherwise register on the stale answer.
    @MainActor @Test func backgroundingForgetsTheCachedNotificationPermission() async throws {
        try await Self.withIdentityContext { context, identity in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let (coordinator, store, endpoint, _) = try Self.relayCoordinator(context,
                identity: try #require(identity), port: 28_940, suite: suite, authorized: true, enabled: true)
            defer { coordinator.background() }
            let admit = try #require(store.automaticRelayRefreshAdmission)
            try await Self.wait("the foreground permission read") { admit(endpoint) != nil }

            coordinator.background()
            coordinator.ownedNotificationAuthorization = false
            coordinator.activate()
            // The refresh's fresh read has not run yet; the old answer must not stand in for it.
            #expect(admit(endpoint) == nil, "A refresh was admitted on the permission read before backgrounding")
            try await Task.sleep(for: .milliseconds(200))
            #expect(admit(endpoint) == nil)
        }
    }

    /// An explicit Enable on a direct route whose token changes while its registration runs:
    /// that attempt, which carries the old token, neither publishes `.failed` nor records its
    /// failure in the backoff, so the new token registers at once (CP-FINAL).
    @MainActor @Test func aStaleDirectEnableAttemptCannotPublishFailureOrParkNewInputs() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: 28_941)
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [endpoint],
                ownedNotificationAuthorization: true, ownedAPNsEnvironment: "sandbox")
            let store = try #require(coordinator.store)
            store.ownedSuppressConnectionStart = true
            coordinator.activate()
            let probe = RelayRegisterProbe()
            defer { probe.released = true; store.ownedBeforePairedNotificationExchange = nil; coordinator.background() }
            var attempts = 0
            store.ownedBeforePairedNotificationExchange = {
                attempts += 1
                if attempts == 1 { while !probe.released { try? await Task.sleep(for: .milliseconds(10)) } }
            }
            let generation = try #require(store.connectionGenerations[endpoint])
            let hello = try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.edited(
                "hello_ack_profile", ["profile": nil, "sessionId": nil, "capabilities": ["notifications"]]))
            store.receive(.hello(hello, authorityPublicKey: nil), from: endpoint, generation: generation)
            #expect(store.machines[0].capabilities.contains("notifications"))

            coordinator.enable(on: endpoint)
            try await Task.sleep(for: .milliseconds(50))
            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))
            try await Self.wait("the Enable's registration in flight") { attempts == 1 }
            #expect(store.pairedNotificationState(for: endpoint) == .registering)

            #expect(coordinator.installPushToken(Data(repeating: 0xcd, count: 32), environment: "sandbox", on: store))
            probe.released = true
            try await Self.wait("the Enable to finish") { !coordinator.enabling }
            #expect(store.pairedNotificationState(for: endpoint) != .failed, "The stale attempt published .failed")
            #expect(coordinator.notice == nil, "The stale attempt's failure was announced")
            try await Self.wait("the new token's registration") {
                attempts == 2 && store.pairedNotificationState(for: endpoint) != .registering
            }

            // A host refusal publishes its state while the inputs are unchanged...
            store.ownedPairedNotificationHostResponse = { Self.hostRefusal("HOST_SETUP_REQUIRED") }
            await store.ensurePushSubscription(for: endpoint, waitForInFlight: true)
            #expect(store.pairedNotificationState(for: endpoint) == .hostSetupRequired)
            // ...but a refusal that lands after the token changed during the key await is stale:
            // the prior state is restored, not `.failed`.
            var refusals = 0
            store.ownedPairedNotificationHostResponse = {
                refusals += 1
                if refusals == 1 {
                    #expect(coordinator.installPushToken(Data(repeating: 0xef, count: 32), environment: "sandbox", on: store))
                } else {
                    while !probe.released { try? await Task.sleep(for: .milliseconds(10)) }
                }
                return Self.hostRefusal("CAPACITY")
            }
            probe.released = false
            await store.ensurePushSubscription(for: endpoint, waitForInFlight: true)
            #expect(refusals >= 1)
            #expect(store.pairedNotificationState(for: endpoint) != .failed, "A stale CAPACITY refusal published .failed")
            #expect(store.pairedNotificationState(for: endpoint) == .hostSetupRequired)
        }
    }

    /// An explicit Enable that queued behind a registration in flight registers with the inputs
    /// current when it starts. A preference change during the wait does not make that
    /// registration's real failure stale: it is announced and enters the backoff (CP-FINAL).
    @MainActor @Test func aQueuedEnableJudgesItsFailureByTheInputsItStartedWith() async throws {
        try await Self.withIdentityContext { context, _ in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: 28_942)
            let coordinator = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedForegroundEndpoints: [endpoint],
                ownedNotificationAuthorization: true, ownedAPNsEnvironment: "sandbox")
            let store = try #require(coordinator.store)
            store.ownedSuppressConnectionStart = true
            coordinator.activate()
            let probe = RelayRegisterProbe()
            defer { probe.released = true; store.ownedBeforePairedNotificationExchange = nil; coordinator.background() }
            var attempts = 0
            store.ownedBeforePairedNotificationExchange = {
                attempts += 1
                if attempts == 1 { while !probe.released { try? await Task.sleep(for: .milliseconds(10)) } }
            }
            let generation = try #require(store.connectionGenerations[endpoint])
            let hello = try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.edited(
                "hello_ack_profile", ["profile": nil, "sessionId": nil, "capabilities": ["notifications"]]))
            store.receive(.hello(hello, authorityPublicKey: nil), from: endpoint, generation: generation)
            #expect(coordinator.installPushToken(Data(repeating: 0xab, count: 32), environment: "sandbox", on: store))
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            let inFlight = Task { await store.ensurePushSubscription(for: endpoint) }
            try await Self.wait("a registration in flight") { attempts == 1 }

            coordinator.enable(on: endpoint)
            try await Task.sleep(for: .milliseconds(50))
            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))
            try await Task.sleep(for: .milliseconds(200))
            #expect(attempts == 1, "The Enable did not queue behind the registration in flight")
            #expect(store.updateNotificationPreferences(NativeNotificationPreferences(questions: false, turnComplete: true)))
            probe.released = true
            _ = await inFlight.value
            try await Self.wait("the queued Enable to finish") { !coordinator.enabling }
            #expect(attempts == 2)
            #expect(store.pairedNotificationState(for: endpoint) == .failed)
            #expect(coordinator.notice != nil, "The queued registration's own failure was suppressed as stale")
            #expect(!coordinator.ownedAutomaticAttemptAllowed(for: endpoint), "The failure did not enter the backoff")
        }
    }

    private static func hostRefusal(_ error: String) -> Data {
        Data("""
        {"type":"notification_host_response","id":"r1","timestamp":"2026-12-16T00:00:00Z",\
        "requestId":"q1","success":false,"error":"\(error)"}
        """.utf8)
    }

    /// The store's own token and READY refreshes of an enabled relay route pass the
    /// coordinator's backoff, and none of them raises `relayNotificationNotice`, which is
    /// for explicit actions only (CP-FINAL).
    @MainActor @Test func automaticRelayRefreshesRespectBackoffAndRaiseNoBanner() async throws {
        try await Self.withIdentityContext { context, identity in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let (coordinator, store, endpoint, generation) = try Self.relayCoordinator(context,
                identity: try #require(identity), port: 28_937, suite: suite, authorized: true, enabled: true)
            defer { store.ownedBeforeRelayRegisterExchange = nil; coordinator.background() }
            let probe = RelayRegisterProbe()
            store.ownedBeforeRelayRegisterExchange = { probe.requests.append($0) }
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))

            // The new token's refresh registers once; the relay is not ready, so it fails.
            try await Self.wait("the token's registration") {
                probe.requests.count == 1 && store.pairedNotificationState(for: endpoint) == .failed
            }
            #expect(!coordinator.ownedAutomaticAttemptAllowed(for: endpoint), "The failure is in the backoff")

            // READY for the parked host waits out its backoff.
            store.receive(.relayReady, from: endpoint, generation: generation)
            try await Task.sleep(for: .milliseconds(300))
            #expect(probe.requests.count == 1, "A READY refresh bypassed the backoff")
            #expect(store.relayNotificationNotice == nil, "An automatic refresh raised a banner")
            #expect(coordinator.notice == nil)
        }
    }

    /// Without OS permission, the store's own token and READY refreshes do not register, and
    /// the automatic revocation that follows raises no banner either (CP-FINAL).
    @MainActor @Test func automaticRelayRefreshesNeedPermissionAndRevokeQuietly() async throws {
        try await Self.withIdentityContext { context, identity in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            let (coordinator, store, endpoint, generation) = try Self.relayCoordinator(context,
                identity: try #require(identity), port: 28_938, suite: suite, authorized: false, enabled: true)
            defer { store.ownedBeforeRelayRegisterExchange = nil; coordinator.background() }
            let probe = RelayRegisterProbe()
            store.ownedBeforeRelayRegisterExchange = { probe.requests.append($0) }
            // The refresh's first pass sees no connected machine, so nothing is revoked yet.
            try await Task.sleep(for: .milliseconds(200))
            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            store.receive(.relayReady, from: endpoint, generation: generation)
            try await Task.sleep(for: .milliseconds(500))
            #expect(probe.requests.isEmpty, "An automatic refresh registered without OS permission")

            // The next pass (every three seconds) revokes the connected machine without a banner.
            try await Self.wait("the automatic revocation") { store.pairedNotificationState(for: endpoint) == .disabled }
            try await Task.sleep(for: .milliseconds(200))
            #expect(probe.requests.isEmpty)
            #expect(store.relayNotificationNotice == nil, "The automatic revocation raised a banner")
            #expect(coordinator.notice == nil)
        }
    }

    /// A new token resets the backoff while a registration is in flight. That attempt, which
    /// carries the old token, fails, and its failure must not park the new token for a minute:
    /// the new token registers at once (CP-FINAL).
    @MainActor @Test func aStaleAttemptCannotUndoATokenResetOfTheBackoff() async throws {
        try await Self.withIdentityContext { context, identity in
            let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
            defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
            // Not yet enabled: the first registration is the coordinator's refresh itself.
            let (coordinator, store, endpoint, generation) = try Self.relayCoordinator(context,
                identity: try #require(identity), port: 28_939, suite: suite, authorized: true, enabled: false)
            let probe = RelayRegisterProbe()
            defer { probe.released = true; probe.releasedAll = true; store.ownedBeforeRelayRegisterExchange = nil; coordinator.background() }
            // Every registration is held: the first until the token changes, the new token's
            // follow-up until the end, so only the stale attempt can touch the backoff.
            store.ownedBeforeRelayRegisterExchange = { request in
                probe.requests.append(request)
                let first = probe.requests.count == 1
                while !(first ? probe.released : probe.releasedAll) { try? await Task.sleep(for: .milliseconds(10)) }
            }
            store.receive(.connected(sessionId: nil), from: endpoint, generation: generation)
            coordinator.acceptPushToken(Data(repeating: 0xab, count: 32))
            try await Self.wait("the refresh's registration in flight") { probe.requests.count == 1 }
            #expect(probe.requests[0].token == String(repeating: "ab", count: 32))

            let newer = Data(repeating: 0xcd, count: 32)
            #expect(coordinator.installPushToken(newer, environment: "sandbox", on: store))
            probe.released = true
            try await Self.wait("the stale attempt's failure") { store.pairedNotificationState(for: endpoint) == .failed }
            try await Self.wait("the new token's registration") { probe.requests.count == 2 }
            #expect(probe.requests[1].token == RelayCrypto.hex(newer))
            try await Task.sleep(for: .milliseconds(200))
            #expect(coordinator.ownedAutomaticAttemptAllowed(for: endpoint),
                    "The stale attempt's failure parked the new token")
        }
    }

    @Test func currentGoldenHostResponsesAndRequestsMatchTheWire() throws {
        let response = try NotificationHostResponse.decode(FixtureConformanceTests.fixture("notification_host_response"))
        #expect(response.success && response.state == "registration_required")
        var golden = try #require(JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("notification_host_request")) as? [String: Any])
        let encoded = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(NotificationHostRequest(action: "enable"))) as? [String: Any])
        golden["id"] = encoded["id"]; golden["timestamp"] = encoded["timestamp"]
        #expect(NSDictionary(dictionary: golden).isEqual(to: encoded))
        var invalid = try #require(JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("notification_host_response")) as? [String: Any])
        invalid["token"] = "private"
        #expect(throws: (any Error).self) { try NotificationHostResponse.decode(JSONSerialization.data(withJSONObject: invalid)) }
        invalid.removeValue(forKey: "token"); invalid["relayUrl"] = "ws://relay.example"
        #expect(throws: (any Error).self) { try NotificationHostResponse.decode(JSONSerialization.data(withJSONObject: invalid)) }
    }
}

#if os(macOS)
@MainActor private final class NotificationFixture {
    let process: OwnedFixtureProcess
    let directory: URL
    let errorLog: FileHandle
    init(root: String) async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-notification-launch-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let log = directory.appendingPathComponent("stderr.log")
        FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600])
        errorLog = try FileHandle(forWritingTo: log)
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/notification-registration-fixture.ts")
        process = try await OwnedFixtureProcess(
            executablePath: "/opt/homebrew/bin/bun",
            arguments: ["--no-env-file", script.path, root],
            currentDirectoryURL: directory,
            environment: ["PATH": "/opt/homebrew/bin:/usr/bin:/bin", "TMPDIR": "/private/tmp"],
            standardError: errorLog,
            ownedDirectory: directory
        )
    }
    func send(_ value: [String: String]) async throws { try await process.writeJSONLine(value) }
    func next() async throws -> [String: Any] {
        try await process.readJSONObject(timeout: .seconds(15), maxBytes: 16_384)
    }
    func stop() async throws {
        let stopPayload = try? JSONSerialization.data(withJSONObject: ["kind": "stop"]) + Data([10])
        let code = await process.stop(gracefulData: stopPayload, graceTimeout: .seconds(10), termTimeout: .seconds(3))
        try? errorLog.close()
        #expect(!process.isRunning && code == 0)
        guard !process.isRunning else { throw RemiPushError.unavailable }
    }
}

@MainActor struct PairedNotificationSourceTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_NOTIFICATION_SOURCE_ROOT"] != nil))
    func coordinatorAutomaticallyRefreshesDirectPreferences() async throws {
        let fixture = try await NotificationFixture(root: #require(ProcessInfo.processInfo.environment["REMI_NOTIFICATION_SOURCE_ROOT"]))
        let context = try OwnedIdentityContext(); defer { try? context.cleanup() }
        let identity = try context.store.loadOrCreate()
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        var coordinator: NativeRelayNotifications?
        do {
            let ready = try await fixture.next()
            let port = try #require(ready["directPort"] as? Int)
            let key = try #require(ready["machineKey"] as? String)
            try await fixture.send(["kind": "authorize", "publicKey": identity.publicKeyBase64, "full": "no"])
            #expect(try await fixture.next()["kind"] as? String == "authorized")
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: port, expectedPublicKey: key)
            let session = URLSession(configuration: .ephemeral,
                delegate: try OwnedRelayCA(path: #require(ready["ca"] as? String)), delegateQueue: nil)
            defer { session.invalidateAndCancel() }
            let current = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedSession: session, ownedForegroundEndpoints: [endpoint],
                ownedNotificationAuthorization: true, ownedAPNsEnvironment: "sandbox")
            coordinator = current
            let store = try #require(current.store)
            current.activate()
            current.acceptPushToken(Data(repeating: 0xab, count: 32))
            let connected = ContinuousClock.now.advanced(by: .seconds(10))
            while store.machines[0].status != .connected {
                try #require(.now < connected); try await Task.sleep(for: .milliseconds(20))
            }
            store.setConnectionPreference(.localOnly, for: endpoint)
            let stable = ContinuousClock.now.advanced(by: .seconds(10))
            while store.machines[0].status != .connected {
                try #require(.now < stable); try await Task.sleep(for: .milliseconds(20))
            }
            let generations = store.connectionGenerations
            func waitFor(_ expected: [String: Bool]) async throws {
                let deadline = ContinuousClock.now.advanced(by: .seconds(8))
                while .now < deadline {
                    try await fixture.send(["kind": "state", "expectedToken": String(repeating: "ab", count: 32)])
                    let actual = try await fixture.next()
                    if actual["tokenMatches"] as? Bool == true, actual["pushPrefs"] as? [String: Bool] == expected { return }
                    try await Task.sleep(for: .milliseconds(150))
                }
                Issue.record("Automatic registration did not reach the requested preference snapshot")
                throw RemiPushError.unavailable
            }
            try await waitFor(["questions": true, "turnComplete": false, "harnessDenied": false, "turnFailed": false, "usageWarning": true])
            defaults.set(false, forKey: NativeNotificationPreferences.questionsKey)
            defaults.set(true, forKey: NativeNotificationPreferences.turnCompleteKey)
            defaults.set(false, forKey: NativeNotificationPreferences.usageWarningKey)
            current.notificationPreferencesDidChange()
            try await waitFor(["questions": false, "turnComplete": true, "harnessDenied": false, "turnFailed": false, "usageWarning": false])
            defaults.set(true, forKey: NativeNotificationPreferences.usageWarningKey)
            defaults.set(true, forKey: NativeNotificationPreferences.questionsKey)
            defaults.set(false, forKey: NativeNotificationPreferences.turnCompleteKey)
            current.notificationPreferencesDidChange()
            try await waitFor(["questions": true, "turnComplete": false, "harnessDenied": false, "turnFailed": false, "usageWarning": true])
            #expect(store.connectionGenerations == generations)
            #expect(store.machines[0].endpoint == endpoint && store.machines[0].connectionPreference == .localOnly)
            current.background(); try await fixture.stop()
        } catch { coordinator?.background(); try? await fixture.stop(); throw error }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_NOTIFICATION_SOURCE_ROOT"] != nil))
    func fullRelayUpdatesPreferencesWithoutReplacingForegroundRoute() async throws {
        let fixture = try await NotificationFixture(root: #require(ProcessInfo.processInfo.environment["REMI_NOTIFICATION_SOURCE_ROOT"]))
        let context = try OwnedIdentityContext(); defer { try? context.cleanup() }
        let identity = try context.store.loadOrCreate()
        var store: MachineStore?
        do {
            let ready = try await fixture.next()
            let encodedKey = try #require(ready["machineKey"] as? String)
            let key = try #require(Data(base64Encoded: encodedKey))
            let relayURL = try #require(ready["relayUrl"] as? String)
            let port = try #require(URLComponents(string: relayURL)?.port)
            try await fixture.send(["kind": "authorize", "publicKey": identity.publicKeyBase64, "full": "yes"])
            #expect(try await fixture.next()["kind"] as? String == "authorized")
            try await fixture.send(["kind": "prepare_relay", "publicKey": identity.publicKeyBase64])
            #expect(try await fixture.next()["kind"] as? String == "relay-enrolled")
            let pin = try RelayMachinePin(relayURL: relayURL, machinePublicKey: RelayCrypto.b64(key))
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: port, relayPin: pin)
            let room = RelayCrypto.room(key)
            let authority = identity.pushAuthority
            let generation = try context.push.generation()
            try context.push.commitMachine(room: room, machinePublicKey: key,
                origin: "https://127.0.0.1:\(port)", relayURL: relayURL, authority: authority, generation: generation)
            let profile = MachineRouteProfile(machineID: RelayCrypto.hex(room), routes: [endpoint],
                connectionPreference: .relayOnly, machinePublicKey: RelayCrypto.b64(key))
            let current = MachineStore(profiles: [profile], identity: identity, clientVersion: "owned-relay-preferences",
                clientId: UUID().uuidString.lowercased(), pushStore: context.push)
            store = current
            let session = URLSession(configuration: .ephemeral, delegate: try OwnedRelayCA(path: #require(ready["ca"] as? String)), delegateQueue: nil)
            defer { session.invalidateAndCancel() }
            current.useOwnedTestSession(session)
            #expect(current.restoreRelayNotificationIntent(on: endpoint))
            current.updateRelayPushToken(Data(repeating: 0xab, count: 32), environment: "sandbox")
            current.start()
            let until = ContinuousClock.now.advanced(by: .seconds(12))
            while current.machines[0].status != .connected || current.pairedNotificationState(for: endpoint) != .registered {
                guard .now < until else {
                    try await fixture.send(["kind": "state", "expectedToken": String(repeating: "ab", count: 32)])
                    let diagnostic = try await fixture.next()
                    Issue.record("Owned relay log: \(diagnostic["relayLogs"] ?? "none")")
                    Issue.record("Owned application hello count: \(diagnostic["relayHelloCount"] ?? 0)")
                    Issue.record("Owned relay status: \(current.machines[0].status), registration: \(String(describing: current.pairedNotificationState(for: endpoint))), notice: \(current.relayNotificationNotice ?? "none")")
                    throw RemiPushError.unavailable
                }
                try await Task.sleep(for: .milliseconds(20))
            }
            let connections = current.connectionGenerations
            try await fixture.send(["kind": "state", "expectedToken": String(repeating: "ab", count: 32)])
            let initial = try await fixture.next()
            #expect((initial["relayHelloCount"] as? Int ?? 0) >= 2)
            #expect(initial["pushPrefs"] as? [String: Bool] == ["questions": true, "turnComplete": false,
                "harnessDenied": false, "turnFailed": false, "usageWarning": true])
            current.updateNotificationPreferences(.init(questions: false, turnComplete: true))
            let deadline = ContinuousClock.now.advanced(by: .seconds(10))
            var actual: [String: Bool]?
            while .now < deadline {
                try await fixture.send(["kind": "state", "expectedToken": String(repeating: "ab", count: 32)])
                actual = try await fixture.next()["pushPrefs"] as? [String: Bool]
                if actual == ["questions": false, "turnComplete": true, "harnessDenied": false, "turnFailed": false, "usageWarning": true] { break }
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(actual == ["questions": false, "turnComplete": true, "harnessDenied": false, "turnFailed": false, "usageWarning": true])
            #expect(current.connectionGenerations == connections)
            #expect(current.machines[0].endpoint == endpoint && current.machines[0].connectionPreference == .relayOnly)
            current.stop(); try await fixture.stop()
        } catch { store?.stop(); try? await fixture.stop(); throw error }
    }

    /// A relay-pinned machine registers automatically once OS permission is allowed,
    /// on its active socket. No push trust is installed first, as after a revoke.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_NOTIFICATION_SOURCE_ROOT"] != nil))
    func relayPinnedMachineAutoRegistersOnItsActiveSocket() async throws {
        let fixture = try await NotificationFixture(root: #require(ProcessInfo.processInfo.environment["REMI_NOTIFICATION_SOURCE_ROOT"]))
        let context = try OwnedIdentityContext(); defer { try? context.cleanup() }
        let identity = try context.store.loadOrCreate()
        let suite = "live.yooz.remi.tests.notifications.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        var coordinator: NativeRelayNotifications?
        do {
            let ready = try await fixture.next()
            let encodedKey = try #require(ready["machineKey"] as? String)
            let key = try #require(Data(base64Encoded: encodedKey))
            let relayURL = try #require(ready["relayUrl"] as? String)
            let port = try #require(URLComponents(string: relayURL)?.port)
            try await fixture.send(["kind": "authorize", "publicKey": identity.publicKeyBase64, "full": "yes"])
            #expect(try await fixture.next()["kind"] as? String == "authorized")
            try await fixture.send(["kind": "prepare_relay", "publicKey": identity.publicKeyBase64])
            #expect(try await fixture.next()["kind"] as? String == "relay-enrolled")
            let pin = try RelayMachinePin(relayURL: relayURL, machinePublicKey: RelayCrypto.b64(key))
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: port, relayPin: pin)
            let room = RelayCrypto.room(key)
            #expect(try context.push.machine(room: room) == nil)
            let session = URLSession(configuration: .ephemeral,
                delegate: try OwnedRelayCA(path: #require(ready["ca"] as? String)), delegateQueue: nil)
            defer { session.invalidateAndCancel() }
            let current = try NativeRelayNotifications(ownedPushStore: context.push, ownedIdentityStore: context.store,
                defaultsSuite: suite, ownedSession: session, ownedForegroundEndpoints: [endpoint],
                ownedNotificationAuthorization: true, ownedAPNsEnvironment: "sandbox")
            coordinator = current
            let store = try #require(current.store)
            current.activate()
            current.acceptPushToken(Data(repeating: 0xab, count: 32))
            let connected = ContinuousClock.now.advanced(by: .seconds(10))
            while store.machines[0].status != .connected {
                try #require(.now < connected); try await Task.sleep(for: .milliseconds(20))
            }
            let generations = store.connectionGenerations
            let registered = ContinuousClock.now.advanced(by: .seconds(15))
            while store.pairedNotificationState(for: endpoint) != .registered {
                guard .now < registered else {
                    Issue.record("Relay auto-registration: \(String(describing: store.pairedNotificationState(for: endpoint))), notice: \(store.relayNotificationNotice ?? "none")")
                    throw RemiPushError.unavailable
                }
                try await Task.sleep(for: .milliseconds(20))
            }
            try await fixture.send(["kind": "state", "expectedToken": String(repeating: "ab", count: 32)])
            let state = try await fixture.next()
            #expect(state["tokenMatches"] as? Bool == true)
            #expect(store.connectionGenerations == generations, "The active relay socket was not replaced")
            #expect(store.machines[0].status == .connected && store.machines[0].endpoint == endpoint)
            #expect(try context.push.machine(room: room)?.notificationOnly == false)
            #expect(current.notice == nil && store.relayNotificationNotice == nil, "Automatic registration raises no banner")
            current.background(); try await fixture.stop()
        } catch { coordinator?.background(); try? await fixture.stop(); throw error }
    }

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_NOTIFICATION_SOURCE_ROOT"] != nil), arguments: [false, true])
    func actualDirectBootstrapRegistersThroughEncryptedScopeAndRequiresContinue(fullEnrollment: Bool) async throws {
        let fixture = try await NotificationFixture(root: #require(ProcessInfo.processInfo.environment["REMI_NOTIFICATION_SOURCE_ROOT"]))
        let context = try OwnedIdentityContext(); defer { try? context.cleanup() }
        let identity = try context.store.loadOrCreate()
        var store: MachineStore?
        do {
            let ready = try await fixture.next()
            let port = try #require(ready["directPort"] as? Int), key = try #require(ready["machineKey"] as? String)
            try await fixture.send(["kind": "authorize", "publicKey": identity.publicKeyBase64, "full": fullEnrollment ? "yes" : "no"])
            #expect(try await fixture.next()["kind"] as? String == "authorized")
            let endpoint = MachineEndpoint(host: "127.0.0.1", port: port, expectedPublicKey: key)
            let current = MachineStore(endpoints: [endpoint], identity: identity,
                clientVersion: "owned-notification-test", clientId: UUID().uuidString.lowercased(), pushStore: context.push)
            store = current
            let session = URLSession(configuration: .ephemeral, delegate: try OwnedRelayCA(path: #require(ready["ca"] as? String)), delegateQueue: nil)
            defer { session.invalidateAndCancel() }
            current.useOwnedTestSession(session); current.start()
            let until = ContinuousClock.now.advanced(by: .seconds(10))
            while current.machines[0].status != .connected || !current.machines[0].capabilities.contains("notifications") {
                try #require(.now < until); try await Task.sleep(for: .milliseconds(20))
            }
            current.updateRelayPushToken(Data(repeating: 0xab, count: 32), environment: "sandbox")
            current.setConnectionPreference(.localOnly, for: endpoint)
            let reconnected = ContinuousClock.now.advanced(by: .seconds(10))
            while current.machines[0].status != .connected {
                try #require(.now < reconnected); try await Task.sleep(for: .milliseconds(20))
            }
            await current.registerPairedNotifications(on: endpoint)
            #expect(current.pairedNotificationState(for: endpoint) == .registered)
            #expect(current.machines[0].routes == [endpoint])
            #expect(current.machines[0].connectionPreference == .localOnly)
            #expect(try context.push.completedMachines().isEmpty)
            try await fixture.send(["kind": "state", "expectedToken": String(repeating: "ab", count: 32)])
            let initial = try await fixture.next()
            #expect(initial["pushPrefs"] as? [String: Bool] == ["questions": true, "turnComplete": false,
                "harnessDenied": false, "turnFailed": false, "usageWarning": true])
            try await fixture.send(["kind": "issue_question"])
            let issued = try await fixture.next()
            #expect(issued["kind"] as? String == "question")
            let carrier = try JSONSerialization.data(withJSONObject: #require(issued["carrier"]))
            current.openRelayNotification(carrier: carrier)
            let opened = try #require(current.verifiedRelayNotification)
            let destination = try #require(current.notificationSessionDestination)
            #expect(opened.machine.notificationOnly)
            #expect(opened.title == "Owned request" && opened.body == "Review this request")
            #expect(destination.machineID == current.machines[0].id && destination.sessionID == "owned-session")
            #expect(current.notificationQuestionID(for: destination) == "owned-question")
            #expect(current.relayNotificationChoices.count == 2)
            #expect(current.machines[0].routes == [endpoint] && current.machines[0].connectionPreference == .localOnly)
            current.closeRelayNotification()

            current.updateNotificationPreferences(.init(questions: false, turnComplete: true))
            await current.registerPairedNotifications(on: endpoint)
            try await fixture.send(["kind": "state", "expectedToken": String(repeating: "ab", count: 32)])
            let changed = try await fixture.next()
            #expect(changed["pushPrefs"] as? [String: Bool] == ["questions": false, "turnComplete": true,
                "harnessDenied": false, "turnFailed": false, "usageWarning": true])
            #expect(current.machines[0].routes == [endpoint] && current.machines[0].connectionPreference == .localOnly)

            try await fixture.send(["kind": "pause_enable"]); _ = try await fixture.next()
            let older = Task { await current.registerPairedNotifications(on: endpoint) }
            #expect(try await fixture.next()["kind"] as? String == "host-waiting")
            current.updateNotificationPreferences(.init())
            try await fixture.send(["kind": "release_enable"]); _ = try await fixture.next()
            await older.value
            await current.registerPairedNotifications(on: endpoint)
            try await fixture.send(["kind": "state", "expectedToken": String(repeating: "ab", count: 32)])
            let latest = try await fixture.next()
            #expect(latest["pushPrefs"] as? [String: Bool] == ["questions": true, "turnComplete": false,
                "harnessDenied": false, "turnFailed": false, "usageWarning": true])
            current.updateRelayPushToken(Data(repeating: 0xcd, count: 32), environment: "sandbox")
            await current.registerPairedNotifications(on: endpoint)
            try await fixture.send(["kind": "state", "expectedToken": String(repeating: "cd", count: 32)])
            #expect(try await fixture.next()["tokenMatches"] as? Bool == true)
            if fullEnrollment {
                try await fixture.send(["kind": "expire_at_upgrade"]); _ = try await fixture.next()
                await current.registerPairedNotifications(on: endpoint)
                #expect(current.pairedNotificationState(for: endpoint) == .renewalRequired)
                try await fixture.send(["kind": "state"])
                #expect(try await fixture.next()["expiredAtUpgrade"] as? Int == 1)
                await current.registerPairedNotifications(on: endpoint, continueAfterInactivity: true)
                #expect(current.pairedNotificationState(for: endpoint) == .registered)
            }
            try await fixture.send(["kind": "expire"]); _ = try await fixture.next()
            await current.registerPairedNotifications(on: endpoint)
            #expect(current.pairedNotificationState(for: endpoint) == .renewalRequired)
            await current.registerPairedNotifications(on: endpoint, continueAfterInactivity: true)
            #expect(current.pairedNotificationState(for: endpoint) == .registered)
            #expect(await current.revokePairedNotifications(on: endpoint))
            #expect(try context.push.notificationMachines().isEmpty)
            try await fixture.send(["kind": "state"])
            #expect(try await fixture.next()["count"] as? Int == 0)
            try await fixture.send(["kind": "pause_enable"]); _ = try await fixture.next()
            let interrupted = Task { await current.registerPairedNotifications(on: endpoint) }
            #expect(try await fixture.next()["kind"] as? String == "host-waiting")
            current.suspendForegroundConnections()
            await interrupted.value
            #expect(current.pairedNotificationState(for: endpoint) != .registering)
            try await fixture.send(["kind": "release_enable"]); _ = try await fixture.next()
            current.start()
            let resumed = ContinuousClock.now.advanced(by: .seconds(10))
            while current.machines[0].status != .connected {
                try #require(.now < resumed); try await Task.sleep(for: .milliseconds(20))
            }
            await current.registerPairedNotifications(on: endpoint)
            #expect(current.pairedNotificationState(for: endpoint) == .registered)
            try await fixture.send(["kind": "pause_enable"]); _ = try await fixture.next()
            let lateRegistration = Task { await current.registerPairedNotifications(on: endpoint) }
            #expect(try await fixture.next()["kind"] as? String == "host-waiting")
            #expect(current.removeMachine(endpoint))
            try await fixture.send(["kind": "release_enable"]); _ = try await fixture.next()
            await lateRegistration.value
            #expect(try context.push.notificationMachines().isEmpty)
            current.stop(); try await fixture.stop()
        } catch { store?.stop(); try? await fixture.stop(); throw error }
    }
}
#endif

/// Records relay registration requests at the store's pre-exchange seam.
@MainActor private final class RelayRegisterProbe {
    var requests: [RelayPushRequest] = []
    var released = false
    var releasedAll = false
}
