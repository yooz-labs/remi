import Darwin
import Foundation
import Observation
import Testing
@testable import RemiKit

/// A session's transcript is loaded once per connection and kept, and a load publishes once.
extension SessionAddressingTests {
    func entry(sessionID: String, id: String, text: String) throws -> TranscriptContentMessage {
        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("transcript_content")) as? [String: Any])
        payload["sessionId"] = sessionID
        payload["entryUuid"] = id
        payload["content"] = text
        return try JSONDecoder().decode(
            TranscriptContentMessage.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    private func complete(sessionID: String, store: MachineStore, machineID: String) throws -> TranscriptLoadCompleteMessage {
        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("transcript_load_complete")) as? [String: Any])
        payload["sessionId"] = sessionID
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        payload["requestId"] = try #require(store.transcriptLoadTimers[key]?.requestID)
        return try JSONDecoder().decode(
            TranscriptLoadCompleteMessage.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    private final class SendCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var value = 0
        func bump() { lock.lock(); value += 1; lock.unlock() }
        var count: Int { lock.lock(); defer { lock.unlock() }; return value }
    }

    /// Lists sessions on a machine as its daemon would, from the real session list fixture.
    private func listSessions(_ fixture: TwoMachines, machine: Int, ids: [String], source: String = "daemon") throws {
        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("session_list_response")) as? [String: Any])
        let template = try #require((payload["sessions"] as? [[String: Any]])?.first)
        payload["sessions"] = ids.map { id -> [String: Any] in
            var entry = template
            entry["sessionId"] = id
            entry["source"] = source
            return entry
        }
        payload["daemonPorts"] = [Int]()
        let response = try JSONDecoder().decode(
            SessionListResponse.self, from: JSONSerialization.data(withJSONObject: payload))
        let route = fixture.routes[machine]
        fixture.store.receive(.sessions(response), from: route, generation: try #require(fixture.store.connectionGenerations[route]))
    }

    /// Waits up to two seconds for an asynchronous send to be counted.
    private func waitForCount(_ counter: SendCounter, _ expected: Int) async {
        for _ in 0..<200 where counter.count < expected { try? await Task.sleep(for: .milliseconds(10)) }
    }

    @Test func aLoadPublishesOnceWhenItCompletesNotPerMessage() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)

        for index in 0..<3 {
            store.receive(.transcript(try entry(sessionID: sid, id: "e\(index)", text: "m\(index)")),
                from: fixture.routes[0], generation: generation)
        }
        #expect(store.transcriptsBySession[key] == nil, "nothing is published while the history replays")

        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: fixture.routes[0], generation: generation)
        #expect(store.transcriptsBySession[key]?.map(\.content) == ["m0", "m1", "m2"])
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
    }

#if DEBUG
    @Test func firstTranscriptLoadHandsOffTheStagedInstance() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let route = fixture.routes[0]
        let generation = try #require(store.connectionGenerations[route])
        let messages = try (0..<3).map { index in
            try entry(sessionID: sid, id: "first-load-\(index)", text: "message-\(index)")
        }

        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        for message in messages {
            store.receive(.transcript(message), from: route, generation: generation)
        }
        let stagedIdentity = try #require(store.ownedTranscriptStagingIdentity(for: key))
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: generation)

        let published = try #require(store.transcriptsBySession[key])
        #expect(ObjectIdentifier(published) == stagedIdentity)
        #expect(published.map(\.entryUuid) == messages.map(\.entryUuid))
        #expect(published.map(\.content) == messages.map(\.content))
    }
#endif

#if DEBUG
    @Test func reconnectReplayKeepsHistoryOrderWithoutDuplicates() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let messages = try (0..<512).map { index in
            try entry(sessionID: sid, id: "history-\(index)", text: "message-\(index)")
        }
        let expected = messages.map(\.entryUuid)
        let route = fixture.routes[0]
        let firstGeneration = try #require(store.connectionGenerations[route])

        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        for message in messages {
            store.receive(.transcript(message), from: route, generation: firstGeneration)
        }
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: firstGeneration)
        #expect(store.transcriptsBySession[key]?.map(\.entryUuid) == expected)

        store.ownedReplaceConnectionGeneration(route)
        let secondGeneration = try #require(store.connectionGenerations[route])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        for message in messages {
            store.receive(.transcript(message), from: route, generation: secondGeneration)
        }
        #expect(
            store.transcriptsBySession[key]?.map(\.entryUuid) == expected,
            "the prior transcript remains published until replay completes"
        )
        let visitsBeforeReplay = try #require(store.transcriptsBySession[key]).testingElementVisits
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: secondGeneration)

        let replayed = try #require(store.transcriptsBySession[key])
        // The merged instance visits about 3N nodes: N removals, N appends, and N compaction visits.
        // The staging instance is not included here; the pure apply work-count test covers that path.
        #expect(replayed.testingElementVisits - visitsBeforeReplay < messages.count * 5)
        #expect(store.transcriptsBySession[key]?.map(\.entryUuid) == expected)
        #expect(store.transcriptsBySession[key]?.map(\.content) == messages.map(\.content))
    }
#endif

    @Test func aLiveEntryAfterTheLoadIsPublishedAtOnce() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "e0", text: "old")), from: fixture.routes[0], generation: generation)
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: fixture.routes[0], generation: generation)

        store.receive(.transcript(try entry(sessionID: sid, id: "e1", text: "live")), from: fixture.routes[0], generation: generation)
        #expect(store.transcriptsBySession[key]?.map(\.content) == ["old", "live"])
    }

    /// Set from an Observation callback, which is not isolated to the main actor.
    private final class ChangeFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var value = false
        func set() { lock.lock(); value = true; lock.unlock() }
        var isSet: Bool { lock.lock(); defer { lock.unlock() }; return value }
    }

    /// The transcript is a reference type, so only storing it in `transcriptsBySession` tells Observation.
    @Test func aLiveEntryOnAPublishedTranscriptNotifiesObservers() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let route = fixture.routes[0]
        let generation = try #require(store.connectionGenerations[route])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "e0", text: "old")), from: route, generation: generation)
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: generation)
        let published = try #require(store.transcriptsBySession[key])

        let changed = ChangeFlag()
        withObservationTracking {
            _ = store.transcriptsBySession[key]
        } onChange: {
            changed.set()
        }
        store.receive(.transcript(try entry(sessionID: sid, id: "e1", text: "live")), from: route, generation: generation)

        #expect(changed.isSet, "a live entry on a published transcript must notify observers")
        #expect(store.transcriptsBySession[key].map { ObjectIdentifier($0) } == ObjectIdentifier(published))
        #expect(published.map(\.content) == ["old", "live"])
    }

    @Test func aRefreshMergedIntoAPublishedTranscriptNotifiesObservers() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let route = fixture.routes[0]
        let generation = try #require(store.connectionGenerations[route])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "e0", text: "old")), from: route, generation: generation)
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: generation)
        let published = try #require(store.transcriptsBySession[key])

        store.ownedReplaceConnectionGeneration(route)
        let refreshGeneration = try #require(store.connectionGenerations[route])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "e1", text: "added")), from: route, generation: refreshGeneration)
        #expect(published.map(\.content) == ["old"], "the refresh is staged until the load completes")

        let changed = ChangeFlag()
        withObservationTracking {
            _ = store.transcriptsBySession[key]
        } onChange: {
            changed.set()
        }
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: route, generation: refreshGeneration)

        #expect(changed.isSet, "a merged refresh must notify observers")
        #expect(published.map(\.content) == ["old", "added"])
    }

    @Test func aCachedTranscriptIsNotRequestedAgain() async throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let sent = SendCounter()
        store.ownedTranscriptSend = { _ in sent.bump() }
        try listSessions(fixture, machine: 0, ids: [sid])
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])

        #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid))
        #expect(!store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid))
        await waitForCount(sent, 1)
        #expect(sent.count == 1, "a load already running is not started again")

        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: fixture.routes[0], generation: generation)
        #expect(!store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid), "a loaded transcript is kept, not replayed on every selection")
        #expect(sent.count == 1)

        // loadTranscript is still an explicit refresh.
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        await waitForCount(sent, 2)
        #expect(sent.count == 2)
    }

    @Test func aLoadFromBeforeAReconnectDoesNotBlockANewOne() async throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let sent = SendCounter()
        store.ownedTranscriptSend = { _ in sent.bump() }
        try listSessions(fixture, machine: 0, ids: [sid])

        #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid))
        store.ownedReplaceConnectionGeneration(fixture.routes[0])
        #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid), "the old connection's load will never complete")
        await waitForCount(sent, 2)
        #expect(sent.count == 2)
    }

    @Test func aTranscriptLoadedBeforeAReconnectIsLoadedAgain() async throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        try listSessions(fixture, machine: 0, ids: [sid])
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])
        store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcriptComplete(try complete(sessionID: sid, store: store, machineID: fixture.ids.a)), from: fixture.routes[0], generation: generation)
        #expect(!store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid))
        store.ownedReplaceConnectionGeneration(fixture.routes[0])
        #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid))
    }

    @Test func aSessionThatIsNotLiveIsLoadedAgainOnEverySelection() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        store.ownedTranscriptSend = { _ in }
        let subagent = "agent-not-a-session"
        let ended = "ended-session"
        try listSessions(fixture, machine: 0, ids: [ended], source: "transcript")
        for id in [subagent, ended] {
            // The route of a subagent comes from session_views; the ended one from its listing.
            store.routeBySession[MachineSessionKey(machineID: fixture.ids.a, sessionID: id)] = fixture.routes[0]
            let generation = try #require(store.connectionGenerations[fixture.routes[0]])
            #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: id))
            store.receive(.transcriptComplete(try complete(sessionID: id, store: store, machineID: fixture.ids.a)), from: fixture.routes[0], generation: generation)
            #expect(store.ensureTranscript(machineID: fixture.ids.a, sessionId: id), "\(id) has no live entries after a one-shot read")
        }
    }

    @Test func warmOrderTakesOneSessionFromEachMachineInTurn() {
        let order = MachineStore.warmOrder([("a", ["a1", "a2", "a3"]), ("b", ["b1"]), ("c", [])])
        #expect(order.map(\.sessionID) == ["a1", "b1", "a2", "a3"])
        #expect(order.map(\.machineID) == ["a", "b", "a", "a"])
    }

    @Test func warmingStartsOnlyTheLimitAndSkipsLoadedSessions() async throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let sent = SendCounter()
        store.ownedTranscriptSend = { _ in sent.bump() }
        let limit = MachineStore.warmTranscriptLimit
        let ids = (0..<(limit + 6)).map { "warm-\($0)" }
        try listSessions(fixture, machine: 0, ids: ids)
        try listSessions(fixture, machine: 1, ids: ["other"])
        // Sessions already loading do not use up the limit.
        for id in ids.prefix(4) { store.loadTranscript(machineID: fixture.ids.a, sessionId: id) }
        await waitForCount(sent, 4)

        store.warmTranscripts(in: [(fixture.ids.a, ids), (fixture.ids.b, ["other"])])
        await waitForCount(sent, 4 + limit)
        try await Task.sleep(for: .milliseconds(50))
        #expect(sent.count == 4 + limit)
        #expect(store.isLoadingTranscript(machineID: fixture.ids.b, sessionID: "other"), "the first machine did not starve the second")
    }

    @Test func aLoadThatTimesOutPublishesWhatArrivedAndIsNotTreatedAsCached() async throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let sent = SendCounter()
        store.ownedTranscriptSend = { _ in sent.bump() }
        store.transcriptLoadTimeoutOverride = .milliseconds(80)
        try listSessions(fixture, machine: 0, ids: [sid])
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])

        store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "e0", text: "partial")), from: fixture.routes[0], generation: generation)
        try await Task.sleep(for: .milliseconds(250))
        #expect(store.transcriptsBySession[key]?.map(\.content) == ["partial"])

        store.ensureTranscript(machineID: fixture.ids.a, sessionId: sid)
        await waitForCount(sent, 2)
        #expect(sent.count == 2, "an incomplete load is retried")
    }

    @Test func anErrorNamingTheSessionEndsAStagedLoadAndPublishesWhatArrived() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let key = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "e0", text: "partial")), from: fixture.routes[0], generation: generation)
        #expect(store.transcriptsBySession[key] == nil)

        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("error")) as? [String: Any])
        payload["details"] = ["sessionId": sid]
        let failure = try JSONDecoder().decode(ErrorMessage.self, from: JSONSerialization.data(withJSONObject: payload))
        store.receive(.error(failure), from: fixture.routes[0], generation: generation)

        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
        #expect(!store.hasStagedTranscript(for: key))
        #expect(store.transcriptsBySession[key]?.map(\.content) == ["partial"])
    }

    @Test func aNotFoundTranscriptErrorMapsToHumanCopyWhileKeepingSessionDetails() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        #expect(store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))

        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("error")) as? [String: Any])
        payload["code"] = "NOT_FOUND"
        payload["message"] = "Transcript for session \(sid) not found"
        payload["details"] = ["sessionId": sid]
        let failure = try JSONDecoder().decode(ErrorMessage.self, from: JSONSerialization.data(withJSONObject: payload))
        store.receive(.error(failure), from: fixture.routes[0], generation: generation)

        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
        #expect(store.latestError?.code == "NOT_FOUND")
        #expect(store.latestError?.message == "This session's history is not available yet.")
        #expect(store.latestError?.message.contains(sid) == false)
        #expect(store.latestError?.details?["sessionId"] == .string(sid))
    }

    @Test func aNonTranscriptNotFoundErrorIsNotRewritten() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])

        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("error")) as? [String: Any])
        payload["code"] = "NOT_FOUND"
        payload["message"] = "Session \(sid) not found"
        payload.removeValue(forKey: "details")
        let failure = try JSONDecoder().decode(ErrorMessage.self, from: JSONSerialization.data(withJSONObject: payload))
        store.receive(.error(failure), from: fixture.routes[0], generation: generation)

        #expect(store.latestError?.code == "NOT_FOUND")
        #expect(store.latestError?.message == "Session \(sid) not found")
        #expect(store.latestError?.details == nil)
    }

    @Test func removingAMachineDropsItsCachedAndStagedTranscripts() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.ownedTranscriptSend = { _ in }
        let keyA = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.receive(.transcript(try entry(sessionID: sid, id: "e0", text: "x")), from: fixture.routes[0], generation: generation)
        #expect(store.removeMachine(fixture.routes[0]))
        #expect(store.transcriptsBySession[keyA] == nil)
        #expect(!store.hasStagedTranscript(for: keyA))
    }
}
