import Foundation
import RemiPush
import SQLite3
import Testing
@testable import RemiKit

#if DEBUG
/// Profile status through the real store (#1789). Events enter where `RemiConnection` hands them over,
/// and outgoing frames are read from `profileFrameSender`, as in `AccountProfileFlowTests`.
@MainActor
struct ProfileStatusStoreTests {
    static let studio = MachineEndpoint(host: "192.0.2.40", port: 28100)
    static let other = MachineEndpoint(host: "192.0.2.41", port: 28100)
    static let key = Data(repeating: 7, count: 32)

    /// One store with what it sent and what it answered.
    @MainActor final class Bench {
        let store: MachineStore
        var frames: [[String: Any]] = []
        var sendResult: RemiConnection.ChatSendResult = .handedOff
        var statuses: [ProfileStatusOutcome] = []
        var checks: [ProfileCheckOutcome] = []

        init(_ store: MachineStore) {
            self.store = store
            store.profileFrameSender = { [unowned self] data in
                if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { frames.append(object) }
                return sendResult
            }
            // Only the test speaks for the machine.
            store.ownedSuppressConnectionStart = true
            store.start()
        }

        var machineID: String { store.machines[0].id }
        func sent(_ type: String) -> [String] { frames.filter { $0["type"] as? String == type }.compactMap { $0["id"] as? String } }

        /// The id of the request that went out.
        @discardableResult
        func list() throws -> String {
            let ticket = store.requestProfileStatus(machineID: machineID) { [unowned self] in statuses.append($0) }
            return try #require(ticket).requestID
        }

        @discardableResult
        func check(_ profileID: String = "work") -> ProfileCheckStart {
            store.checkProfile(machineID: machineID, profileID: profileID) { [unowned self] in checks.append($0) }
        }
    }

    private func bench(_ endpoints: [MachineEndpoint] = [studio]) -> Bench {
        Bench(MachineStore(endpoints: endpoints, identity: ClientIdentity(), clientVersion: "test", clientId: "test"))
    }

    @discardableResult
    private func admit(_ bench: Bench, _ endpoint: MachineEndpoint = studio, key: Data? = key,
                       capabilities: [String] = ["session_profiles", "profile_status"]) throws -> UUID {
        let generation = try hello(bench, endpoint, key: key, capabilities: capabilities)
        #expect(bench.store.machineIndex(containing: endpoint).map { bench.store.machines[$0].status } == .connected)
        return generation
    }

    @discardableResult
    private func hello(_ bench: Bench, _ endpoint: MachineEndpoint = studio, key: Data? = key,
                       capabilities: [String] = ["session_profiles", "profile_status"],
                       harnesses: [String] = ["claude"]) throws -> UUID {
        let generation = try #require(bench.store.connectionGenerations[endpoint])
        var changes: [String: Any?] = ["profile": nil, "sessionId": nil, "capabilities": capabilities, "machine": nil,
                                       "harnesses": harnesses]
        if let key {
            changes["machine"] = ["id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": "Studio",
                                  "platform": "darwin", "remiVersion": "0.9.8", "harnesses": ["claude"], "capabilities": []]
            bench.store.ownedObserveParentHello(endpoint, key: key)
        }
        let hello = try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.edited("hello_ack_profile", changes))
        bench.store.receive(.hello(hello, authorityPublicKey: key), from: endpoint, generation: generation)
        return generation
    }

    private func row(_ id: String, _ login: String = "signed_in", at time: String = "2026-01-01T00:00:00.000Z") -> [String: Any] {
        ["id": id, "label": id.capitalized, "isDefault": false, "selectable": true,
         "harnesses": [["harness": "claude", "expects": "subscription", "login": login, "checkedAt": time]]]
    }

    private func answer(_ bench: Bench, _ requestID: String, _ profiles: [[String: Any]]? = nil, refused: String? = nil,
                        fixture: String = "profile_status_response", changes: [String: Any?] = [:],
                        from endpoint: MachineEndpoint = studio, generation: UUID? = nil) throws {
        var edits = changes
        edits["requestId"] = requestID
        if let profiles { edits["profiles"] = profiles }
        if let refused { edits["refused"] = refused }
        let data = try FixtureConformanceTests.edited(fixture, edits)
        let type = try JSONDecoder().decode(Envelope.self, from: data).type
        let current = try #require(bench.store.connectionGenerations[endpoint])
        bench.store.receive(.profileStatus(try #require(ProfileStatusReply.decode(type: type, from: data))),
                            from: endpoint, generation: generation ?? current)
    }

    private func known(_ bench: Bench) -> KnownProfileStatus? { bench.store.lastKnownProfileStatus(machineID: bench.machineID) }

    private func signIns(_ bench: Bench) -> [String: ProfileSignIn] {
        Dictionary(uniqueKeysWithValues: (known(bench)?.profiles ?? []).compactMap { entry in
            entry.harnesses.first.map { (entry.id, $0.signIn) }
        })
    }

    private func temporaryCache() -> ProfileStatusCache {
        ProfileStatusCache(directory: FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-profile-status-\(UUID())", isDirectory: true))
    }

    // MARK: Capability

    @Test func aMachineWithoutTheCapabilityIsAskedNothing() throws {
        let bench = bench()
        defer { bench.store.stop() }
        #expect(bench.store.profileStatusSupport(machineID: bench.machineID) == .unavailable)
        try admit(bench, capabilities: ["session_profiles"])
        guard case .incapable(let message) = bench.store.profileStatusSupport(machineID: bench.machineID) else {
            Issue.record("Expected no support")
            return
        }
        #expect(message.contains("cannot show or check the sign-in of its profiles. Update remi on that machine and restart it."))
        #expect(bench.store.requestProfileStatus(machineID: bench.machineID) { _ in } == nil)
        #expect(bench.store.requestProfileSettings(machineID: bench.machineID, profileID: "work") { _ in } == nil)
        #expect(bench.store.requestProfileGuide(machineID: bench.machineID, guide: .list) { _ in } == nil)
        #expect(bench.check() == .unavailable)
        #expect(bench.frames.isEmpty)
        // The picker's lookup is another capability and still goes out.
        #expect(bench.store.requestAccountProfiles(machineID: bench.machineID, directory: nil) { _ in } != nil)
        #expect(bench.frames.count == 1)
    }

    @Test func theRelayIsAsGoodAsADirectConnection() throws {
        let identity = ClientIdentity()
        let pin = try RelayMachinePin(relayURL: "ws://127.0.0.1:1", machinePublicKey: RelayCrypto.b64(identity.publicKeyRaw))
        let relay = MachineEndpoint(host: "127.0.0.1", port: 1, relayPin: pin)
        let bench = bench([relay])
        defer { bench.store.stop() }
        try admit(bench, relay, key: identity.publicKeyRaw)
        let id = try bench.list()
        try answer(bench, id, [row("work")], from: relay)
        #expect(signIns(bench) == ["work": .signedIn])
    }

    // MARK: Check

    @Test func oneCheckSendsOneFrame() throws {
        let bench = bench()
        defer { bench.store.stop() }
        try admit(bench)
        try answer(bench, try bench.list(), [row("work", "signed_out"), row("lab")])
        let observedAt = try #require(known(bench)).observedAt

        guard case .sent(let first) = bench.check() else { Issue.record("Not sent"); return }
        #expect(bench.store.isCheckingProfile(machineID: bench.machineID, profileID: "work"))
        #expect(bench.check() == .alreadyRunning)
        #expect(bench.sent("profile_check_request") == [first.requestID])
        // Another profile has a check of its own.
        #expect(!bench.store.isCheckingProfile(machineID: bench.machineID, profileID: "lab"))
        guard case .sent = bench.check("lab") else { Issue.record("Not sent"); return }

        try answer(bench, first.requestID, [row("work", at: "2026-01-01T00:01:00.000Z")])
        #expect(!bench.store.isCheckingProfile(machineID: bench.machineID, profileID: "work"))
        guard case .answered(let result) = bench.checks.last else { Issue.record("No result"); return }
        #expect(result.entry.harnesses[0].signIn == .signedIn)
        #expect(!result.isEarlierResult)
        #expect(signIns(bench) == ["work": .signedIn, "lab": .signedIn])
        #expect(known(bench)?.observedAt == observedAt, "One profile's check does not make the list newer")

        // Too soon: the machine sends the result it has. It is shown with its age.
        guard case .sent(let again) = bench.check() else { Issue.record("Not sent"); return }
        try answer(bench, again.requestID, [row("work", at: "2026-01-01T00:01:00.000Z")])
        guard case .answered(let earlier) = bench.checks.last else { Issue.record("No result"); return }
        #expect(earlier.isEarlierResult)
        #expect(earlier.entry.harnesses[0].checkedDate == Date(timeIntervalSince1970: 1_767_225_660))
        #expect(bench.checks.count == 2)
    }

    @Test func aLateReplyOfAnOlderConnectionIsIgnored() throws {
        let bench = bench([Self.studio, Self.other])
        defer { bench.store.stop() }
        try admit(bench, Self.other, key: Data(repeating: 9, count: 32))
        let generation = try admit(bench)
        try answer(bench, try bench.list(), [row("work", "signed_out")])
        guard case .sent(let lost) = bench.check() else { Issue.record("Not sent"); return }
        bench.store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        #expect(bench.checks == [.failed(.connectionLost)])
        #expect(bench.check() == .unavailable)

        // The same connection comes back with a new admission; the check may run again.
        try admit(bench)
        guard case .sent(let current) = bench.check() else { Issue.record("Not sent"); return }
        try answer(bench, lost.requestID, [row("work")])
        #expect(bench.store.isCheckingProfile(machineID: bench.machineID, profileID: "work"))
        #expect(signIns(bench) == ["work": .signedOut])

        // Another machine that is connected as well names the same request.
        let elsewhere = try #require(bench.store.connectionGenerations[Self.other])
        try answer(bench, current.requestID, [row("work")], from: Self.other, generation: elsewhere)
        #expect(bench.store.isCheckingProfile(machineID: bench.machineID, profileID: "work"))
        #expect(bench.checks.count == 1)
        #expect(signIns(bench) == ["work": .signedOut])
        #expect(bench.store.lastKnownProfileStatus(machineID: Self.other.id) == nil)
        // The right one settles it.
        try answer(bench, current.requestID, [row("work", at: "2026-01-01T00:01:00.000Z")])
        #expect(signIns(bench) == ["work": .signedIn])
        guard case .answered = bench.checks.last, bench.checks.count == 2 else { Issue.record("No result"); return }
    }

    @Test func aReplacedConnectionAnswersTooLate() throws {
        let bench = bench()
        defer { bench.store.stop() }
        let generation = try admit(bench)
        try answer(bench, try bench.list(), [row("work", "signed_out")])
        guard case .sent(let current) = bench.check() else { Issue.record("Not sent"); return }
        // A replaced connection answers for its own request too late.
        bench.store.ownedReplaceConnectionGeneration(Self.studio)
        try answer(bench, current.requestID, [row("work")], generation: generation)
        #expect(signIns(bench) == ["work": .signedOut])
        #expect(bench.checks == [.failed(.connectionLost)])

        // It ended with its connection, once, and does not hold up the next press.
        try admit(bench)
        guard case .sent = bench.check() else { Issue.record("Not sent"); return }
        #expect(bench.checks == [.failed(.connectionLost)])
        #expect(bench.sent("profile_check_request").count == 2)
    }

    @Test func aCheckAnsweredWhileAListIsMadeIsTheNewerOne() throws {
        // Decision 2: order results by arrival, not by the hub's clock.
        let bench = bench()
        defer { bench.store.stop() }
        try admit(bench)
        // A list asked before a Check answered does not replace that Check's answer.
        let list = try bench.list()
        guard case .sent(let check) = bench.check() else { Issue.record("Not sent"); return }
        try answer(bench, check.requestID, [row("work", at: "2026-01-01T00:01:00.000Z")])
        try answer(bench, list, [row("work", "signed_out", at: "2026-01-01T00:03:00.000Z"), row("lab")])
        #expect(signIns(bench) == ["work": .signedIn, "lab": .signedIn])
        #expect(bench.store.isProfileCheckFresh(machineID: bench.machineID, profileID: "work"))
        // A Check answer always replaces what is there, even if the hub clock moved backward.
        guard case .sent(let late) = bench.check() else { Issue.record("Not sent"); return }
        try answer(bench, try bench.list(), [row("work", "signed_out", at: "2026-01-01T00:05:00.000Z"), row("lab")])
        #expect(signIns(bench) == ["work": .signedOut, "lab": .signedIn])
        try answer(bench, late.requestID, [row("work", at: "2026-01-01T00:02:00.000Z")])
        #expect(signIns(bench) == ["work": .signedIn, "lab": .signedIn])
        #expect(bench.store.isProfileCheckFresh(machineID: bench.machineID, profileID: "work"))
        // The next list asked after that Check counts again and clears fresh Check confirmation.
        try answer(bench, try bench.list(), [row("work", "signed_out")])
        #expect(signIns(bench) == ["work": .signedOut])
        #expect(!bench.store.isProfileCheckFresh(machineID: bench.machineID, profileID: "work"))
    }

    // MARK: One result

    @Test func everyRequestEndsOnce() async throws {
        let bench = bench()
        defer { bench.store.stop() }
        try admit(bench)

        // The socket did not take it.
        bench.sendResult = .notInvoked
        try bench.list()
        bench.sendResult = .uncertain
        try bench.list()
        #expect(bench.statuses == [.failed(.notSent), .failed(.connectionLost)])
        bench.sendResult = .handedOff

        // An error frame that names the request ends it, without a banner.
        func error(_ requestID: String) -> ErrorMessage {
            ErrorMessage(type: "error", id: "e", timestamp: "2026-01-01T00:00:00.000Z", code: "INTERNAL_ERROR",
                         message: "Failed to read profile status", details: ["requestId": .string(requestID)])
        }
        let generation = try #require(bench.store.connectionGenerations[Self.studio])
        let failing = try bench.list()
        bench.store.receive(.error(error(failing)), from: Self.studio, generation: generation)
        #expect(bench.statuses.last == .failed(.machineError))
        #expect(bench.store.latestError == nil)
        bench.store.receive(.error(error(failing)), from: Self.studio, generation: generation)
        #expect(bench.store.latestError != nil, "Another request's error is shown as before")

        // An answer out of shape, of another kind, or about another profile.
        try answer(bench, try bench.list(), changes: ["profiles": 1])
        try answer(bench, try bench.list(), fixture: "profile_guide_response")
        #expect(bench.statuses.suffix(2) == [.failed(.unreadable), .failed(.unreadable)])
        guard case .sent(let check) = bench.check() else { Issue.record("Not sent"); return }
        try answer(bench, check.requestID, [row("lab")])
        #expect(bench.checks == [.failed(.unreadable)])

        // No answer in time.
        bench.store.profileStatusTimeout = .milliseconds(50)
        let count = bench.statuses.count
        try bench.list()
        let deadline = ContinuousClock.now.advanced(by: .seconds(60))
        while bench.statuses.count == count, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        #expect(bench.statuses.last == .failed(.timedOut))
        #expect(bench.statuses.count == count + 1)

        // Stopping the store ends what is under way.
        bench.store.profileStatusTimeout = .seconds(130)
        try bench.list()
        bench.store.stop()
        #expect(bench.statuses.last == .failed(.connectionLost))
        #expect(bench.statuses.count == count + 2)
        #expect(bench.store.profileStatus.pending.isEmpty)
    }

    /// The caller has its result, and the machine answers later on the same connection (a profile that
    /// changes during a slow check is checked again).
    @Test func aLateAnswerUpdatesTheRowsAndCallsNobody() async throws {
        let bench = bench()
        defer { bench.store.stop() }
        let generation = try admit(bench)
        try answer(bench, try bench.list(), [row("work", "signed_out"), row("lab", "signed_out")])
        func expire(_ send: () throws -> String) async throws -> String {
            bench.store.profileStatusTimeout = .milliseconds(30)
            let count = bench.statuses.count + bench.checks.count
            let id = try send()
            bench.store.profileStatusTimeout = .seconds(130)
            let deadline = ContinuousClock.now.advanced(by: .seconds(60))
            while bench.statuses.count + bench.checks.count == count, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(10))
            }
            return id
        }
        func check(_ profileID: String) throws -> String {
            guard case .sent(let ticket) = bench.check(profileID) else { throw CocoaError(.featureUnsupported) }
            return ticket.requestID
        }

        let list = try await expire { try bench.list() }
        #expect(bench.statuses.last == .failed(.timedOut))
        try answer(bench, list, [row("work"), row("lab", "signed_out")])
        #expect(signIns(bench) == ["work": .signedIn, "lab": .signedOut])
        #expect(bench.statuses.count == 2)

        // A late check does not count as running. Each profile's is remembered, and of two for one profile
        // the newer one.
        let replaced = try await expire { try check("work") }
        let first = try await expire { try check("work") }
        #expect(!bench.store.isCheckingProfile(machineID: bench.machineID, profileID: "work"))
        let second = try await expire { try check("lab") }
        #expect(bench.checks.allSatisfy { $0 == .failed(.timedOut) })
        #expect(Set(bench.store.profileStatus.pending.keys) == [first, second])
        try answer(bench, replaced, [row("work", "signed_out", at: "2026-01-01T00:03:00.000Z")])
        #expect(signIns(bench) == ["work": .signedIn, "lab": .signedOut])
        try answer(bench, first, [row("work", "signed_out", at: "2026-01-01T00:01:00.000Z")])
        try answer(bench, second, [row("lab", at: "2026-01-01T00:01:00.000Z")])
        #expect(signIns(bench) == ["work": .signedOut, "lab": .signedIn])
        #expect(bench.checks.count == 3)

        // A machine keeps 16 late requests; the oldest goes first.
        var many: [String] = []
        for number in 0..<17 { many.append(try await expire { try check("p\(number)") }) }
        #expect(Set(bench.store.profileStatus.pending.keys) == Set(many.dropFirst()))
        for id in many.dropFirst() { try answer(bench, id, [], refused: "unknown_profile") }
        #expect(bench.store.profileStatus.pending.isEmpty)

        // A late answer that is older than a row that came meanwhile does not undo it.
        let old = try await expire { try bench.list() }
        try answer(bench, try check("work"), [row("work", "signed_out", at: "2026-01-01T00:02:00.000Z")])
        #expect(signIns(bench) == ["work": .signedOut, "lab": .signedIn])
        try answer(bench, old, [row("work"), row("lab")])
        #expect(signIns(bench) == ["work": .signedOut, "lab": .signedIn])

        // It goes with its connection.
        let gone = try await expire { try bench.list() }
        #expect(bench.store.profileStatus.pending.count == 1)
        bench.store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        #expect(bench.store.profileStatus.pending.isEmpty)
        let count = bench.statuses.count
        try admit(bench)
        try answer(bench, gone, [])
        #expect(known(bench)?.profiles.count == 2)
        #expect(bench.statuses.count == count)
    }

    /// What a request holds while it waits does not grow with the lists that come meanwhile.
    @Test func aRequestCollectsOnlyTheRowsItsAnswerNeeds() throws {
        let bench = bench()
        defer { bench.store.stop() }
        try admit(bench)
        let list = try bench.list()
        guard case .sent(let work) = bench.check(), case .sent(let lab) = bench.check("lab") else { Issue.record("Not sent"); return }
        let settings = try #require(bench.store.requestProfileSettings(machineID: bench.machineID, profileID: "work") { _ in })
        let guide = try #require(bench.store.requestProfileGuide(machineID: bench.machineID, guide: .list) { _ in })
        func arrived(_ id: String) -> Set<String>? { bench.store.profileStatus.pending[id].map { Set($0.arrived.keys) } }

        for number in 0..<5 { try answer(bench, try bench.list(), [row("work"), row("p\(number)")]) }
        #expect(arrived(list) == [])
        // A Check replaces what is there on arrival, so it collects no rows from concurrent lists.
        #expect(arrived(work.requestID) == [])
        // A list that omits `lab` voids `lab`'s open check (review point 3).
        #expect(arrived(lab.requestID) == nil)
        try answer(bench, work.requestID, [row("work")])
        #expect(arrived(list) == ["work"])
        #expect(arrived(settings.requestID) == [])
        #expect(arrived(guide.requestID) == [])
    }

    // MARK: Callers that change the store

    /// The first caller removes the machine. What that sets off waits until this caller has returned.
    @Test func oneCallerAtATime() throws {
        let bench = bench()
        defer { bench.store.stop() }
        try admit(bench)
        let store = bench.store
        var events: [String] = []
        func caller() {
            events.append("begins")
            store.removeMachine(Self.studio)
            events.append("returns")
        }
        _ = store.requestProfileStatus(machineID: Self.studio.id) { _ in caller() }
        _ = store.checkProfile(machineID: Self.studio.id, profileID: "work") { _ in caller() }
        store.stop()
        #expect(events == ["begins", "returns", "begins", "returns"])
        #expect(store.machines.isEmpty)
    }

    /// One waiting check and one late list, on a machine whose route is then retired without an event.
    private func waitForAnswers(_ bench: Bench) async throws {
        bench.store.profileStatusTimeout = .milliseconds(30)
        try bench.list()
        bench.store.profileStatusTimeout = .seconds(130)
        let deadline = ContinuousClock.now.advanced(by: .seconds(60))
        while bench.statuses.isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        #expect(bench.statuses == [.failed(.timedOut)])
        guard case .sent = bench.check() else { throw CocoaError(.featureUnsupported) }
        #expect(bench.store.profileStatus.pending.count == 2)
    }

    @Test func anotherConnectionPreferenceEndsTheRequestsAtOnce() async throws {
        let key = ClientIdentity().publicKeyRaw
        let pin = try RelayMachinePin(relayURL: "ws://127.0.0.1:1", machinePublicKey: RelayCrypto.b64(key))
        let relay = MachineEndpoint(host: "127.0.0.1", port: 1, relayPin: pin)
        let profile = MachineRouteProfile(machineID: try MachineIdentityVerifier.machineID(forPublicKey: key),
            routes: [Self.studio, relay], machinePublicKey: RelayCrypto.b64(key))
        let bench = Bench(MachineStore(profiles: [profile], identity: ClientIdentity(), clientVersion: "test", clientId: "test"))
        defer { bench.store.stop() }
        let direct = bench.store.machines[0].endpoint
        #expect(direct.relayPin == nil)
        try admit(bench, direct, key: key)
        try await waitForAnswers(bench)
        // No connection starts in this test, so the relay does not connect.
        bench.store.setConnectionPreference(.relayOnly, for: direct)
        #expect(bench.checks == [.failed(.connectionLost)])
        #expect(bench.statuses.count == 1)
        #expect(bench.store.profileStatus.pending.isEmpty)
        #expect(bench.store.machines[0].status == .connecting)
    }

    @Test func aFailedForgetEndsTheRequestsAtOnce() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-x2-\(UUID())", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("public.sqlite")
        let push = try RemiPushStore.ownedTestStore(file: file, service: "live.yooz.remi.tests.profile-status", account: UUID().uuidString)
        let bench = Bench(MachineStore(endpoints: [Self.studio], identity: ClientIdentity(), clientVersion: "test",
                                       clientId: "test", pushStore: push))
        defer { bench.store.stop() }
        try admit(bench)
        try await waitForAnswers(bench)
        var database: OpaquePointer?
        try #require(sqlite3_open(file.path, &database) == SQLITE_OK)
        defer { sqlite3_close(database) }
        try #require(sqlite3_exec(database, "DROP TABLE machine_trust", nil, nil, nil) == SQLITE_OK)

        #expect(!bench.store.removeMachine(Self.studio), "The notification trust cannot be removed")
        #expect(bench.store.machines.count == 1)
        #expect(bench.checks == [.failed(.connectionLost)])
        #expect(bench.statuses.count == 1)
        #expect(bench.store.profileStatus.pending.isEmpty)
    }

    enum Ending: CaseIterable, Sendable { case hello, lostConnection, rejected, stop, forget, answer, error, otherRoute }

    /// A caller may remove the machine when it hears the result, whatever ended its request.
    @Test(arguments: Ending.allCases, [1, 2]) func aCallerMayRemoveTheMachine(_ ending: Ending, _ machines: Int) throws {
        let bench = bench(machines == 1 ? [Self.studio] : [Self.studio, Self.other])
        defer { bench.store.stop() }
        if machines == 2 { try admit(bench, Self.other, key: Data(repeating: 9, count: 32)) }
        let generation = try admit(bench)
        let store = bench.store
        let other = store.machine(withIdentifier: Self.other.id)
        var results = 0, depth = -1
        let ticket = store.requestProfileStatus(machineID: Self.studio.id) { _ in
            results += 1
            depth = store.profileReports.depth
            #expect(store.removeMachine(Self.studio))
        }
        let id = try #require(ticket).requestID
        switch ending {
        case .hello: try hello(bench, harnesses: ["codex"])
        case .lostConnection: store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        case .rejected: store.receive(.rejected(reason: "Refused"), from: Self.studio, generation: generation)
        case .stop: store.stop()
        case .forget: #expect(store.removeMachine(Self.studio))
        case .answer: try answer(bench, id, [row("work")])
        case .error:
            store.receive(.error(ErrorMessage(type: "error", id: "e", timestamp: "2026-01-01T00:00:00.000Z",
                code: "INTERNAL_ERROR", message: "Failed", details: ["requestId": .string(id)])),
                from: Self.studio, generation: generation)
        case .otherRoute:
            // The machine moved to another admission without a word; the next request finds the stale one.
            store.profileAdmissions[Self.studio] = AccountProfileAdmission(generation: generation, id: UUID())
            _ = store.requestProfileSettings(machineID: Self.studio.id, profileID: "work") { _ in }
        }
        #expect(results == 1)
        #expect(depth == 0, "Every change of the store was complete")
        #expect(store.machines.map(\.id) == (machines == 1 ? [] : [Self.other.id]))
        #expect(store.profileStatus.known.isEmpty)
        #expect(store.profileStatus.pending.isEmpty)
        if let other {
            let after = try #require(store.machine(withIdentifier: Self.other.id))
            #expect(after.harnesses == other.harnesses)
            #expect(after.helloAck == other.helloAck)
            #expect(after.displayName == other.displayName)
            if ending != .stop { #expect(after.status == .connected) }
        }
    }

    /// The picker's lookup ends on the same path.
    @Test(arguments: [1, 2]) func aLookupsCallerMayRemoveTheMachine(_ machines: Int) throws {
        let bench = bench(machines == 1 ? [Self.studio] : [Self.studio, Self.other])
        defer { bench.store.stop() }
        if machines == 2 { try admit(bench, Self.other, key: Data(repeating: 9, count: 32)) }
        let generation = try admit(bench)
        var results = 0
        _ = bench.store.requestAccountProfiles(machineID: Self.studio.id, directory: nil) { _ in
            results += 1
            #expect(bench.store.removeMachine(Self.studio))
        }
        bench.store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        #expect(results == 1)
        #expect(bench.store.machines.map(\.id) == (machines == 1 ? [] : [Self.other.id]))
    }

    @Test func aCallerMayRemoveAMachineThatWasMerged() throws {
        let bench = bench([Self.studio, Self.other])
        defer { bench.store.stop() }
        try admit(bench)
        var results = 0
        _ = bench.store.requestProfileStatus(machineID: Self.studio.id) { _ in
            results += 1
            #expect(bench.store.machines.count == 1)
            #expect(bench.store.removeMachine(Self.other))
        }
        try hello(bench, Self.other)
        #expect(results == 1)
        #expect(bench.store.machines.isEmpty)
    }

    @Test func refusalsAreToldApart() throws {
        let bench = bench()
        defer { bench.store.stop() }
        try admit(bench)
        try answer(bench, try bench.list(), [row("work"), row("lab")])
        // An error in the settings file says nothing about the sign-in, so the last list stays.
        try answer(bench, try bench.list(), [], refused: "profiles_invalid")
        #expect(bench.statuses.last == .refused(.init(.profilesInvalid)))
        #expect(known(bench)?.profiles.count == 2)
        // A profile that the machine no longer has for this device goes.
        guard case .sent(let check) = bench.check() else { Issue.record("Not sent"); return }
        try answer(bench, check.requestID, [], refused: "unknown_profile")
        #expect(bench.checks == [.refused(.init(.unknownProfile))])
        #expect(known(bench)?.profiles.map(\.id) == ["lab"])
    }

    @Test func settingsAndGuidesReachTheOneWhoAsked() throws {
        let bench = bench()
        defer { bench.store.stop() }
        try admit(bench)
        func settings() -> KnownProfileSettings? {
            bench.store.lastKnownProfileSettings(machineID: bench.machineID, profileID: "work")
        }
        var shown: [ProfileSettingsOutcome] = []
        func ask() throws -> String {
            _ = bench.store.requestProfileSettings(machineID: bench.machineID, profileID: "work") { shown.append($0) }
            return try #require(bench.sent("profile_settings_request").last)
        }
        try answer(bench, try ask(), fixture: "profile_settings_response_rules")
        #expect(settings()?.settings.rules?.claude?.deny == ["Edit(<path>)"])
        #expect(shown == [.answered(try #require(settings()))])
        try answer(bench, try ask(), fixture: "profile_settings_response_default")
        #expect(shown.last == .failed(.unreadable), "The answer is about another profile")
        #expect(settings() != nil)
        // The profile left the machine's list.
        try answer(bench, try bench.list(), [row("lab")])
        #expect(settings() == nil)

        var guides: [ProfileGuideOutcome] = []
        for fixture in ["profile_guide_response", "profile_guide_response_refused"] {
            _ = bench.store.requestProfileGuide(machineID: bench.machineID, guide: .login(id: "work")) { guides.append($0) }
            try answer(bench, try #require(bench.sent("profile_guide_request").last), fixture: fixture)
        }
        guard case .answered(let steps) = guides.first else { Issue.record("No steps"); return }
        #expect(steps.compactMap(\.copyText).count == 4)
        #expect(guides.last == .refused(.init(.inUse)))
    }

    // MARK: Last known

    @Test func anOfflineMachineKeepsItsListAlsoAfterARestart() throws {
        let cache = temporaryCache()
        defer { try? FileManager.default.removeItem(at: cache.directory) }
        let first = bench()
        first.store.restoreProfileStatus(from: cache)
        let generation = try admit(first)
        try answer(first, try first.list(), [row("work"), row("lab", "signed_out")])
        let live = try #require(known(first))
        #expect(abs(live.observedAt.timeIntervalSinceNow) < 60)
        first.store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        #expect(known(first) == live)
        #expect(first.store.requestProfileStatus(machineID: first.machineID) { _ in } == nil)
        let saved = first.store.persistableProfiles
        first.store.stop()
        #expect(known(first) == live)

        func restart() -> Bench {
            let next = Bench(MachineStore(profiles: saved, identity: ClientIdentity(), clientVersion: "test", clientId: "test"))
            next.store.restoreProfileStatus(from: cache)
            return next
        }
        let second = restart()
        defer { second.store.stop() }
        let restored = try #require(known(second))
        #expect(restored.profiles == live.profiles)
        #expect(abs(restored.observedAt.timeIntervalSince(live.observedAt)) < 0.01, "The age counts from the machine's answer")
        let permissions = try FileManager.default.attributesOfItem(atPath: cache.fileURL.path)[.posixPermissions] as? Int
        #expect(permissions == 0o600)

        // Forgetting the machine removes it from the store and from the disk.
        #expect(second.store.removeMachine(Self.studio))
        #expect(second.store.profileStatus.known.isEmpty)
        #expect(cache.load().isEmpty)
        #expect(!FileManager.default.fileExists(atPath: cache.fileURL.path))
        let third = restart()
        defer { third.store.stop() }
        #expect(known(third) == nil)
    }

    @Test func forgettingOneMachineKeepsTheOther() throws {
        let cache = temporaryCache()
        defer { try? FileManager.default.removeItem(at: cache.directory) }
        let bench = bench([Self.studio, Self.other])
        defer { bench.store.stop() }
        bench.store.restoreProfileStatus(from: cache)
        for (endpoint, key) in [(Self.studio, Self.key), (Self.other, Data(repeating: 9, count: 32))] {
            try admit(bench, endpoint, key: key)
            _ = bench.store.requestProfileStatus(machineID: endpoint.id) { _ in }
            try answer(bench, try #require(bench.sent("profile_status_request").last), [row("work")], from: endpoint)
        }
        #expect(cache.load().count == 2)
        _ = bench.store.requestProfileStatus(machineID: Self.studio.id) { bench.statuses.append($0) }
        #expect(bench.store.removeMachine(Self.studio))
        #expect(bench.statuses == [.failed(.connectionLost)])
        #expect(cache.load().map(\.machineID) == [Self.other.id])
        #expect(bench.store.lastKnownProfileStatus(machineID: Self.other.id) != nil)
    }

    @Test func aListOfAnotherKeyIsNotShownAndGoes() throws {
        let cache = temporaryCache()
        defer { try? FileManager.default.removeItem(at: cache.directory) }
        let first = bench()
        first.store.restoreProfileStatus(from: cache)
        try admit(first)
        try answer(first, try first.list(), [row("work")])
        first.store.stop()
        #expect(cache.load().count == 1)

        // The same address without a proven key yet: the list waits, unseen, and goes with another key.
        let second = bench()
        defer { second.store.stop() }
        second.store.restoreProfileStatus(from: cache)
        #expect(known(second) == nil)
        #expect(cache.load().count == 1)
        try admit(second, key: Data(repeating: 9, count: 32))
        #expect(second.store.profileStatus.known.isEmpty)
        #expect(cache.load().isEmpty)

        // Without authentication nothing says whose list it is: it is shown and not saved.
        let third = bench()
        defer { third.store.stop() }
        third.store.restoreProfileStatus(from: cache)
        try admit(third, key: nil)
        try answer(third, try third.list(), [row("work")])
        #expect(known(third)?.profiles.count == 1)
        #expect(cache.load().isEmpty)
    }

    @Test func aListOutlivesTheMergeOfTwoRoutes() throws {
        let bench = bench([Self.studio, Self.other])
        defer { bench.store.stop() }
        try admit(bench)
        try answer(bench, try bench.list(), [row("work")])
        try admit(bench, Self.other)
        #expect(bench.store.machines.count == 1)
        #expect(signIns(bench) == ["work": .signedIn])
    }

    /// A run that ended between the write and the rename left the list in the temporary file.
    @Test func aTemporaryFileIsNotLeftBehind() throws {
        let cache = temporaryCache()
        let manager = FileManager.default
        defer { try? manager.removeItem(at: cache.directory) }
        try manager.createDirectory(at: cache.directory, withIntermediateDirectories: true)
        func plant() throws {
            try Data("Work".utf8).write(to: cache.temporaryURL)
            try manager.setAttributes([.posixPermissions: 0o644], ofItemAtPath: cache.temporaryURL.path)
        }
        func isLeft() -> Bool { manager.fileExists(atPath: cache.temporaryURL.path) }
        // At the start.
        try plant()
        let bench = bench()
        defer { bench.store.stop() }
        bench.store.restoreProfileStatus(from: cache)
        #expect(!isLeft())
        // Before a write, which uses a new file and not the one that lies there.
        try plant()
        try admit(bench)
        try answer(bench, try bench.list(), [row("work")])
        #expect(!isLeft())
        #expect(cache.load().count == 1)
        func isProtected(_ url: URL) throws -> Bool {
            let attrs = try manager.attributesOfItem(atPath: url.path)
            let posixOK = attrs[.posixPermissions] as? Int == 0o600
            let backupOK = try url.resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true
            #if os(iOS)
            let classOK = attrs[.protectionKey] as? FileProtectionType == .complete
            #else
            let classOK = (attrs[.protectionKey] as? FileProtectionType).map { $0 == .complete } ?? true
            #endif
            return posixOK && backupOK && classOK
        }
        #expect(try isProtected(cache.fileURL))
        // When the last machine is forgotten.
        try plant()
        #expect(bench.store.removeMachine(Self.studio))
        #expect(!isLeft())
        // The temporary file has the protection of the file, and never takes over another one.
        try cache.writeTemporaryFile(Data("Work".utf8))
        #expect(try isProtected(cache.temporaryURL))
        #expect(throws: (any Error).self) { try cache.writeTemporaryFile(Data()) }
    }

    @Test func aDamagedFileCountsAsEmpty() throws {
        let cache = temporaryCache()
        defer { try? FileManager.default.removeItem(at: cache.directory) }
        try FileManager.default.createDirectory(at: cache.directory, withIntermediateDirectories: true)
        for text in ["", "{", #"{"version":2,"machines":[]}"#] {
            try Data(text.utf8).write(to: cache.fileURL)
            #expect(cache.load().isEmpty)
        }
        let bench = bench()
        defer { bench.store.stop() }
        bench.store.restoreProfileStatus(from: cache)
        try admit(bench)
        try answer(bench, try bench.list(), [row("work")])
        #expect(cache.load().count == 1)
    }

    @Test func protectionOrBackupExclusionFailureDeletesCacheFile() throws {
        // Decision 4: failing to protect or exclude from backups deletes the cache file.
        let cacheDir = temporaryCache().directory
        let manager = FileManager.default
        defer { try? manager.removeItem(at: cacheDir) }
        let sample = [ProfileStatusCache.Record(
            machineID: "studio",
            machineKey: RelayCrypto.b64(Self.key),
            observedAt: 1_767_225_600_000,
            profiles: [ProfileStatusEntry(id: "work", label: "Work", isDefault: false, selectable: true, harnesses: [])]
        )]

        let normal = ProfileStatusCache(directory: cacheDir)
        normal.save(sample)
        #expect(manager.fileExists(atPath: normal.fileURL.path))

        var failingBackup = ProfileStatusCache(directory: cacheDir)
        failingBackup.excludeFromBackup = { _ in throw CocoaError(.fileWriteNoPermission) }
        failingBackup.save(sample)
        #expect(!manager.fileExists(atPath: normal.fileURL.path))
        #expect(!manager.fileExists(atPath: normal.temporaryURL.path))

        normal.save(sample)
        #expect(manager.fileExists(atPath: normal.fileURL.path))

        var failingProtection = ProfileStatusCache(directory: cacheDir)
        failingProtection.applyFileProtection = { _ in throw CocoaError(.fileWriteNoPermission) }
        failingProtection.save(sample)
        #expect(!manager.fileExists(atPath: normal.fileURL.path))
        #expect(!manager.fileExists(atPath: normal.temporaryURL.path))
    }

    @Test func aListWithoutAProfileVoidsOpenCheckSettingsAndGuideRequests() throws {
        // Review round 1 point 3 & round 2 point 3: a list omitting `work` voids open Check,
        // Settings, and profile-scoped Guide requests for `work` while keeping `.list` guides live.
        let cache = temporaryCache()
        defer { try? FileManager.default.removeItem(at: cache.directory) }
        let bench = bench()
        defer { bench.store.stop() }
        bench.store.restoreProfileStatus(from: cache)
        try admit(bench)
        try answer(bench, try bench.list(), [row("work"), row("lab")])

        guard case .sent(let checkTicket) = bench.check("work") else { Issue.record("Not sent"); return }
        var settingsOutcomes: [ProfileSettingsOutcome] = []
        let settingsTicket = try #require(bench.store.requestProfileSettings(machineID: bench.machineID, profileID: "work") {
            settingsOutcomes.append($0)
        })
        var loginGuideOutcomes: [ProfileGuideOutcome] = []
        let loginGuideTicket = try #require(bench.store.requestProfileGuide(machineID: bench.machineID, guide: .login(id: "work")) {
            loginGuideOutcomes.append($0)
        })
        var listGuideOutcomes: [ProfileGuideOutcome] = []
        let listGuideTicket = try #require(bench.store.requestProfileGuide(machineID: bench.machineID, guide: .list) {
            listGuideOutcomes.append($0)
        })

        // Confirmed list without `work` arrives first.
        try answer(bench, try bench.list(), [row("lab")])
        #expect(bench.checks == [.refused(.init(.unknownProfile))])
        #expect(settingsOutcomes == [.refused(.init(.unknownProfile))])
        #expect(loginGuideOutcomes == [.refused(.init(.unknownProfile))])
        #expect(listGuideOutcomes.isEmpty, "Unscoped .list guide stays pending")

        // Late Check, Settings and Guide replies for `work` arrive afterward on the same socket and are ignored.
        try answer(bench, checkTicket.requestID, [row("work")])
        try answer(bench, settingsTicket.requestID, fixture: "profile_settings_response_rules")
        try answer(bench, loginGuideTicket.requestID, fixture: "profile_guide_response")
        #expect(loginGuideOutcomes.count == 1)
        #expect(known(bench)?.profiles.map(\.id) == ["lab"])
        #expect(cache.load().first?.profiles.map(\.id) == ["lab"])
        #expect(bench.store.lastKnownProfileSettings(machineID: bench.machineID, profileID: "work") == nil)

        // The unscoped `.list` guide still receives its answer.
        try answer(bench, listGuideTicket.requestID, fixture: "profile_guide_response")
        #expect(listGuideOutcomes.count == 1)
        if case .answered(let steps)? = listGuideOutcomes.first { #expect(!steps.isEmpty) } else { Issue.record("Expected list guide answer") }
    }

    @Test func currentFreshnessSeparatesLiveListFromFreshNonEarlierCheck() throws {
        // Round 2 decision 1:
        // (a) A live list makes `isProfileStatusCurrent` true (plain display) but NEVER makes `isProfileCheckFresh` true.
        // (b) Only a Check sent on this connection with `!isEarlierResult` makes `isProfileCheckFresh` true.
        let cache = temporaryCache()
        defer { try? FileManager.default.removeItem(at: cache.directory) }
        let first = bench()
        first.store.restoreProfileStatus(from: cache)
        let generation = try admit(first)
        try answer(first, try first.list(), [row("work", "signed_out", at: "2026-01-01T00:00:00.000Z"), row("lab")])
        #expect(first.store.isProfileStatusCurrent(machineID: first.machineID, profileID: "work"))
        #expect(!first.store.isProfileCheckFresh(machineID: first.machineID, profileID: "work"), "A list never grants fresh Check confirmation")

        // A Check during the hub's pause returns the same timestamp (`isEarlierResult == true`):
        // row stays live, but `isProfileCheckFresh` stays false.
        guard case .sent(let pausedCheck) = first.check("work") else { Issue.record("Not sent"); return }
        try answer(first, pausedCheck.requestID, [row("work", "signed_out", at: "2026-01-01T00:00:00.000Z")])
        #expect(first.store.isProfileStatusCurrent(machineID: first.machineID, profileID: "work"))
        #expect(!first.store.isProfileCheckFresh(machineID: first.machineID, profileID: "work"))

        // A genuinely new Check (`isEarlierResult == false`) makes `isProfileCheckFresh` true.
        guard case .sent(let freshCheck) = first.check("work") else { Issue.record("Not sent"); return }
        try answer(first, freshCheck.requestID, [row("work", "signed_out", at: "2026-01-01T00:01:00.000Z")])
        #expect(first.store.isProfileCheckFresh(machineID: first.machineID, profileID: "work"))

        // A failed Check clears both live and fresh for `work` while `lab` stays live.
        guard case .sent(let failedCheck) = first.check("work") else { Issue.record("Not sent"); return }
        first.store.receive(.error(ErrorMessage(type: "error", id: "e1", timestamp: "2026-01-01T00:00:00.000Z", code: "INTERNAL", message: "boom", details: ["requestId": .string(failedCheck.requestID)])),
                            from: Self.studio, generation: generation)
        #expect(!first.store.isProfileStatusCurrent(machineID: first.machineID, profileID: "work"))
        #expect(!first.store.isProfileCheckFresh(machineID: first.machineID, profileID: "work"))
        #expect(first.store.isProfileStatusCurrent(machineID: first.machineID, profileID: "lab"))

        // Going offline clears both.
        first.store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        #expect(!first.store.isProfileStatusCurrent(machineID: first.machineID, profileID: "lab"))
        #expect(!first.store.isProfileCheckFresh(machineID: first.machineID, profileID: "lab"))

        // Second connection admitted and receiving a cached list reply: live is true, fresh Check is false.
        let saved = first.store.persistableProfiles
        first.store.stop()
        let second = Bench(MachineStore(profiles: saved, identity: ClientIdentity(), clientVersion: "test", clientId: "test"))
        defer { second.store.stop() }
        second.store.ownedSuppressConnectionStart = true
        second.store.start()
        second.store.restoreProfileStatus(from: cache)
        #expect(!second.store.isProfileStatusCurrent(machineID: second.machineID, profileID: "work"))
        #expect(!second.store.isProfileCheckFresh(machineID: second.machineID, profileID: "work"))
        let secondEndpoint = second.store.machines[0].endpoint
        try admit(second, secondEndpoint)
        try answer(second, try second.list(), [row("work", "signed_out", at: "2026-01-01T00:01:00.000Z")], from: secondEndpoint)
        #expect(second.store.isProfileStatusCurrent(machineID: second.machineID, profileID: "work"))
        #expect(!second.store.isProfileCheckFresh(machineID: second.machineID, profileID: "work"))
    }

    @Test func emailShapedLabelsAreReplacedByIDBeforeStorageAndDisplay() throws {
        // Review point 4: email-shaped labels are replaced by id before persisting or speaking.
        let cache = temporaryCache()
        defer { try? FileManager.default.removeItem(at: cache.directory) }
        let bench = bench()
        defer { bench.store.stop() }
        bench.store.restoreProfileStatus(from: cache)
        try admit(bench)
        let emailRow: [String: Any] = [
            "id": "corp", "label": "alice@example.com", "isDefault": false, "selectable": true,
            "harnesses": [["harness": "claude", "expects": "subscription", "login": "signed_in", "checkedAt": "2026-01-01T00:00:00.000Z"]],
        ]
        try answer(bench, try bench.list(), [emailRow])
        let rawDisk = try String(contentsOf: cache.fileURL, encoding: .utf8)
        #expect(!rawDisk.contains("alice@example.com"))
        #expect(cache.load().first?.profiles.first?.label == "corp")
        #expect(known(bench)?.profiles.first?.shownLabel == "corp")
    }
}
#endif
