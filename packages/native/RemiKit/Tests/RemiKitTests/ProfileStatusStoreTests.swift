import Foundation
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
        let generation = try #require(bench.store.connectionGenerations[endpoint])
        var changes: [String: Any?] = ["profile": nil, "sessionId": nil, "capabilities": capabilities, "machine": nil]
        if let key {
            changes["machine"] = ["id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": "Studio",
                                  "platform": "darwin", "remiVersion": "0.9.8", "harnesses": ["claude"], "capabilities": []]
            bench.store.ownedObserveParentHello(endpoint, key: key)
        }
        let hello = try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.edited("hello_ack_profile", changes))
        bench.store.receive(.hello(hello, authorityPublicKey: key), from: endpoint, generation: generation)
        #expect(bench.store.machineIndex(containing: endpoint).map { bench.store.machines[$0].status } == .connected)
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
        let bench = bench()
        defer { bench.store.stop() }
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

        // A replaced connection answers for its own request too late.
        bench.store.ownedReplaceConnectionGeneration(Self.studio)
        try answer(bench, current.requestID, [row("work")], generation: generation)
        #expect(signIns(bench) == ["work": .signedOut])
        #expect(bench.checks.count == 1)

        // The stale request does not hold up the next press, and ends once.
        try admit(bench)
        guard case .sent = bench.check() else { Issue.record("Not sent"); return }
        #expect(bench.checks == [.failed(.connectionLost), .failed(.connectionLost)])
        #expect(bench.sent("profile_check_request").count == 3)
    }

    @Test func aCheckAnsweredWhileAListIsMadeIsTheNewerOne() throws {
        let bench = bench()
        defer { bench.store.stop() }
        try admit(bench)
        try answer(bench, try bench.list(), [row("work", "signed_out"), row("lab", "signed_out")])
        let list = try bench.list()
        guard case .sent(let check) = bench.check() else { Issue.record("Not sent"); return }
        try answer(bench, check.requestID, [row("work", at: "2026-01-01T00:01:00.000Z")])
        try answer(bench, list, [row("work", "signed_out"), row("lab")])
        #expect(signIns(bench) == ["work": .signedIn, "lab": .signedIn])
        // The next list counts again.
        try answer(bench, try bench.list(), [row("work", "signed_out")])
        #expect(signIns(bench) == ["work": .signedOut])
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

        // No answer at all, then a late one.
        bench.store.profileStatusTimeout = .milliseconds(50)
        let count = bench.statuses.count
        let slow = try bench.list()
        let deadline = ContinuousClock.now.advanced(by: .seconds(60))
        while bench.statuses.count == count, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        #expect(bench.statuses.last == .failed(.timedOut))
        try answer(bench, slow, [row("work")])
        #expect(bench.statuses.count == count + 1)
        #expect(known(bench) == nil)
        #expect(bench.store.profileStatus.pending.isEmpty)

        // Stopping the store ends what is under way.
        bench.store.profileStatusTimeout = .seconds(130)
        try bench.list()
        bench.store.stop()
        #expect(bench.statuses.last == .failed(.connectionLost))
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
}
#endif
