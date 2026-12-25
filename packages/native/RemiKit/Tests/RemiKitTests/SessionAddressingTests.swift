import CryptoKit
import Darwin
import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

/// #1601: two machines can hold the same session id; a request names its machine.
@MainActor
@Suite(.serialized)
struct SessionAddressingTests {
    func decode<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        try JSONDecoder().decode(T.self, from: FixtureConformanceTests.fixture(name))
    }

    func listener() throws -> (Int32, Int) {
        let descriptor = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard descriptor >= 0 else { throw CocoaError(.fileReadUnknown) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
        } }
        guard bound == 0, Darwin.listen(descriptor, 8) == 0 else { Darwin.close(descriptor); throw CocoaError(.fileReadUnknown) }
        var size = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &address) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.getsockname(descriptor, $0, &size) } }
        return (descriptor, Int(UInt16(bigEndian: address.sin_port)))
    }

    struct TwoMachines {
        let store: MachineStore
        let routes: [MachineEndpoint]
        let ids: (a: String, b: String)
        let sessionID: String
        let sockets: [Int32]
    }

    /// The legacy ack fixture, listing `capabilities` when given (a daemon that lists them also names its version).
    func helloAck(capabilities: [String]?) throws -> HelloAckMessage {
        guard let capabilities else { return try decode("hello_ack_legacy", as: HelloAckMessage.self) }
        var value = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("hello_ack_legacy")) as? [String: Any])
        value["protocolVersion"] = 1
        value["capabilities"] = capabilities
        return try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: value))
    }

    /// Two connected machines that both hold the fixture question's session id.
    func twoMachines(helloCapabilities: [String]? = nil) throws -> TwoMachines {
        let first = try listener(), second = try listener()
        let keys = [Curve25519.Signing.PrivateKey().publicKey.rawRepresentation,
                    Curve25519.Signing.PrivateKey().publicKey.rawRepresentation]
        let profiles = try zip(keys, [first.1, second.1]).map { key, port in
            MachineRouteProfile(machineID: try MachineIdentityVerifier.machineID(forPublicKey: key),
                routes: [MachineEndpoint(host: "127.0.0.1", port: port)], machinePublicKey: RelayCrypto.b64(key))
        }
        let store = MachineStore(profiles: profiles, identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.start()
        let hello = try helloAck(capabilities: helloCapabilities)
        let question = try decode("question", as: QuestionMessage.self)
        var routes: [MachineEndpoint] = []
        for (index, key) in keys.enumerated() {
            let machine = store.machines[index]
            let route = try #require(store.connectionGenerations.keys.first { machine.routingRoutes.contains($0) })
            let generation = try #require(store.connectionGenerations[route])
            store.receive(.hello(hello, authorityPublicKey: key), from: route, generation: generation)
            store.receive(.question(question), from: route, generation: generation)
            routes.append(route)
        }
        return TwoMachines(store: store, routes: routes, ids: (store.machines[0].id, store.machines[1].id),
            sessionID: question.sessionId, sockets: [first.0, second.0])
    }

    @Test func structuredBindingUpdateKeepsUncertainRowOnItsOriginalSession() async throws {
        let fixture = try StructuredChatProjectionFixture()
        let store = fixture.store
        defer { store.stop() }
        try fixture.admit(thread: fixture.threadID)
        #expect(await store.sendChat(machineID: fixture.machineID, sessionId: fixture.sessionID, content: "owned intent"))
        try fixture.admit(thread: UUID().uuidString.lowercased())
        let row = try #require(store.outgoingMessages(machineID: fixture.machineID, sessionID: fixture.sessionID).first)
        #expect(row.delivery == .structured(.uncertain(.deliveryUnknown)))
        #expect(store.outgoingMessages(machineID: fixture.machineID, sessionID: UUID().uuidString).isEmpty)
        #expect(await !store.sendChat(machineID: fixture.machineID, sessionId: fixture.sessionID, content: "owned preserved draft"))
    }

    @Test func structuredAcceptanceRetiresOnTranscriptOrSessionEndAndKeepsUncertainty() async throws {
        let fixture = try StructuredChatProjectionFixture()
        let store = fixture.store
        defer { store.stop() }
        try fixture.admit(thread: fixture.threadID)

        func rows() -> [OutgoingMessage] {
            store.outgoingMessages(machineID: fixture.machineID, sessionID: fixture.sessionID)
        }

        func send(_ text: String, sequence: UInt32, outcome: StructuredChatOutcome) async throws -> OutgoingMessage {
            try #require(await store.sendChat(machineID: fixture.machineID, sessionId: fixture.sessionID, content: text))
            let row = try #require(rows().last)
            try #require(row.delivery == .structuredPending)
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
                                    sessionId: fixture.sessionID)
            let result = StructuredChatResult(header: header, sequence: sequence, requestID: row.id, outcome: outcome)
            store.receive(.structuredChatResult(result, generation: fixture.socket),
                          from: fixture.endpoint, generation: fixture.connection)
            try #require(rows().last?.delivery == .structured(outcome))
            return row
        }

        let text = "matching Codex message"
        let accepted = StructuredChatOutcome.accepted(method: .start, turnID: fixture.threadID)
        _ = try await send(text, sequence: 1, outcome: accepted)
        let otherAccepted = try await send("accepted without a transcript entry", sequence: 2, outcome: accepted)
        let uncertain = try await send(text, sequence: 3, outcome: .uncertain(.deliveryUnknown))

        let entry = try transcriptContent(sessionID: fixture.sessionID, text: text, role: "user",
                                          entryUuid: UUID().uuidString, createdAt: Date())
        store.receive(.transcript(entry), from: fixture.endpoint, generation: fixture.connection)
        #expect(rows().map(\.id) == [otherAccepted.id, uncertain.id])
        #expect(rows().last?.delivery == .structured(.uncertain(.deliveryUnknown)))

        var update = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("session_update")) as? [String: Any])
        var session = try #require(update["session"] as? [String: Any])
        session["id"] = fixture.sessionID
        session["endedAt"] = Date().ISO8601Format()
        session["isActive"] = false
        update["session"] = session
        let ended = try JSONDecoder().decode(SessionUpdateMessage.self, from: JSONSerialization.data(withJSONObject: update))
        store.receive(.sessionUpdate(ended), from: fixture.endpoint, generation: fixture.connection)
        #expect(rows().map(\.id) == [uncertain.id])
        #expect(rows().last?.delivery == .structured(.uncertain(.deliveryUnknown)))
    }

    @Test func structuredAcceptanceRetiresWhenTranscriptArrivesFirstAndKeepsUncertainty() async throws {
        let fixture = try StructuredChatProjectionFixture()
        let store = fixture.store
        defer { store.stop() }
        try fixture.admit(thread: fixture.threadID)

        let key = store.sessionKey(machineID: fixture.machineID, sessionID: fixture.sessionID)
        let origin = OutgoingOrigin(endpoint: fixture.endpoint, connection: fixture.connection, socket: fixture.socket)
        let text = "matching Codex message"
        let uncertainID = UUID().uuidString.lowercased()
        try #require(store.trackOutgoing(key: key, id: uncertainID, content: text, origin: origin))
        let groupID = try #require(store.outgoingBySession[key]?.items.first?.groupID)
        try #require(store.recordOutgoingSendResult(.uncertain, groupID: groupID, messageID: uncertainID, origin: origin))

        try #require(await store.sendChat(machineID: fixture.machineID, sessionId: fixture.sessionID, content: text))
        let pending = try #require(store.outgoingBySession[key]?.items.last)
        try #require(pending.delivery == .structuredPending)
        let entry = try transcriptContent(sessionID: fixture.sessionID, text: text, role: "user",
                                          entryUuid: UUID().uuidString, createdAt: Date())
        store.receive(.transcript(entry), from: fixture.endpoint, generation: fixture.connection)
        #expect(store.outgoingBySession[key]?.items.map(\.delivery) == [.uncertain, .structuredPending])

        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
                                sessionId: fixture.sessionID)
        let accepted = StructuredChatOutcome.accepted(method: .start, turnID: fixture.threadID)
        let result = StructuredChatResult(header: header, sequence: 1, requestID: pending.id, outcome: accepted)
        store.receive(.structuredChatResult(result, generation: fixture.socket),
                      from: fixture.endpoint, generation: fixture.connection)
        let rows = store.outgoingMessages(machineID: fixture.machineID, sessionID: fixture.sessionID)
        #expect(rows.map(\.id) == [uncertainID])
        #expect(rows.first?.delivery == .uncertain)
    }

    private func transcriptContent(
        sessionID: String, text: String, role: String? = nil, entryUuid: String? = nil, createdAt: Date? = nil
    ) throws -> TranscriptContentMessage {
        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("transcript_content")) as? [String: Any])
        payload["sessionId"] = sessionID
        payload["content"] = text
        if let role { payload["role"] = role }
        if let entryUuid { payload["entryUuid"] = entryUuid }
        if let createdAt, var message = payload["message"] as? [String: Any] {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            message["createdAt"] = formatter.string(from: createdAt)
            payload["message"] = message
        }
        return try JSONDecoder().decode(TranscriptContentMessage.self,
            from: JSONSerialization.data(withJSONObject: payload))
    }

    private func questionMessage(sessionID: String, claudeSessionId: String? = nil) throws -> QuestionMessage {
        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("question")) as? [String: Any])
        payload["sessionId"] = sessionID
        if let claudeSessionId { payload["claudeSessionId"] = claudeSessionId }
        return try JSONDecoder().decode(QuestionMessage.self,
            from: JSONSerialization.data(withJSONObject: payload))
    }

    @Test func codexHelloOnlyIdentifiesItsOwnSessionOnItsCurrentRoute() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let route = fixture.routes[0]
        let generation = try #require(store.connectionGenerations[route])
        let list = try decode("session_list_response_accepts_typed_chat", as: SessionListResponse.self)
        let row = try #require(list.sessions.dropFirst().first)
        try #require(row.harness == "claude")
        for endpoint in fixture.routes {
            let current = try #require(store.connectionGenerations[endpoint])
            store.receive(.sessions(list), from: endpoint, generation: current)
        }
        var payload = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("hello_ack_legacy")) as? [String: Any])
        payload["sessionId"] = row.id
        payload["harness"] = "codex"
        let ack = try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: payload))
        let authority = try #require(store.helloAcksByEndpoint[route]?.authorityKey)
        store.ownedObserveParentHello(route, key: authority)
        store.receive(.hello(ack, authorityPublicKey: authority), from: route, generation: generation)
        #expect(store.nativeChatHarness(machineID: fixture.ids.a, session: row) == "codex")
        #expect(store.nativeChatHarness(machineID: fixture.ids.b, session: row) == "claude")
        let another = try #require(list.sessions.first)
        #expect(store.nativeChatHarness(machineID: fixture.ids.a, session: another) == another.harness)
        store.ownedReplaceConnectionGeneration(route)
        #expect(store.nativeChatHarness(machineID: fixture.ids.a, session: row) == "claude")
    }

    @Test func transcriptsAreKeptPerMachine() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let keyA = MachineSessionKey(machineID: fixture.ids.a, sessionID: sid)
        let keyB = MachineSessionKey(machineID: fixture.ids.b, sessionID: sid)
        let generationA = try #require(store.connectionGenerations[fixture.routes[0]])
        store.receive(.transcript(try transcriptContent(sessionID: sid, text: "from A")),
            from: fixture.routes[0], generation: generationA)
        #expect(store.transcriptsBySession[keyA]?.map(\.content) == ["from A"])
        #expect(store.transcriptsBySession[keyB] == nil)

        let generationB = try #require(store.connectionGenerations[fixture.routes[1]])
        store.receive(.transcript(try transcriptContent(sessionID: sid, text: "from B")),
            from: fixture.routes[1], generation: generationB)
        #expect(store.transcriptsBySession[keyB]?.map(\.content) == ["from B"])
        #expect(store.transcriptsBySession[keyA]?.map(\.content) == ["from A"])

        // Forgetting machine A leaves machine B's transcript alone.
        #expect(store.removeMachine(fixture.routes[0]))
        #expect(store.transcriptsBySession[keyA] == nil)
        #expect(store.transcriptsBySession[keyB]?.map(\.content) == ["from B"])
    }

    @Test func sameQuestionIDInDifferentSessionsDoesNotReplaceAnotherCard() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let original = try #require(store.machines.first { $0.id == fixture.ids.a }?.questions.first)
        let secondSession = "00000000-0000-4000-8000-00000000b002"
        let second = try questionMessage(sessionID: secondSession)
        #expect(second.question.id == original.question.id)
        let generation = try #require(store.connectionGenerations[fixture.routes[0]])
        store.receive(.question(second), from: fixture.routes[0], generation: generation)

        let a = try #require(store.machines.first { $0.id == fixture.ids.a })
        let b = try #require(store.machines.first { $0.id == fixture.ids.b })
        #expect(Set(a.questions.filter { $0.question.id == original.question.id }.map(\.sessionId)) ==
                Set([original.sessionId, secondSession]))
        #expect(b.questions.contains { $0.sessionId == original.sessionId && $0.question.id == original.question.id })

        let resolution: [String: Any] = ["type": "question_resolved", "id": UUID().uuidString,
            "timestamp": "2026-10-31T00:00:00.000Z", "sessionId": secondSession,
            "questionId": second.question.id, "reason": "answered"]
        let resolved = try JSONDecoder().decode(QuestionResolvedMessage.self,
            from: JSONSerialization.data(withJSONObject: resolution))
        store.receive(.questionResolved(resolved), from: fixture.routes[0], generation: generation)
        let afterA = try #require(store.machines.first { $0.id == fixture.ids.a })
        let afterB = try #require(store.machines.first { $0.id == fixture.ids.b })
        #expect(afterA.questions.contains { $0.sessionId == original.sessionId && $0.question.id == original.question.id })
        #expect(!afterA.questions.contains { $0.sessionId == secondSession && $0.question.id == original.question.id })
        #expect(afterB.questions.contains { $0.sessionId == original.sessionId && $0.question.id == original.question.id })
    }

    @Test func questionLookupRequiresExactSessionAndMachine() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let original = try #require(store.machines.first { $0.id == fixture.ids.a }?.questions.first)
        let sessionA = original.sessionId, sessionB = "00000000-0000-4000-8000-00000000b002"
        let generationA = try #require(store.connectionGenerations[fixture.routes[0]])
        let generationB = try #require(store.connectionGenerations[fixture.routes[1]])
        store.receive(.question(try questionMessage(sessionID: sessionA, claudeSessionId: "binding-a")),
            from: fixture.routes[0], generation: generationA)
        store.receive(.question(try questionMessage(sessionID: sessionB, claudeSessionId: "binding-b")),
            from: fixture.routes[0], generation: generationA)
        store.receive(.question(try questionMessage(sessionID: sessionA, claudeSessionId: "binding-other-machine")),
            from: fixture.routes[1], generation: generationB)
        let a = try #require(store.machines.first { $0.id == fixture.ids.a })
        let b = try #require(store.machines.first { $0.id == fixture.ids.b })
        let id = original.question.id
        #expect(a.question(sessionID: sessionA, questionID: id)?.claudeSessionId == "binding-a")
        #expect(a.question(sessionID: sessionB, questionID: id)?.claudeSessionId == "binding-b")
        #expect(b.question(sessionID: sessionA, questionID: id)?.claudeSessionId == "binding-other-machine")
        #expect(b.question(sessionID: sessionB, questionID: id) == nil)
        #expect(a.question(sessionID: sessionA, questionID: "missing") == nil)
    }

    @Test func questionSnapshotReconcilesOnlyItsSession() throws {
        let sessionA = "00000000-0000-4000-8000-00000000a001"
        let sessionB = "00000000-0000-4000-8000-00000000b002"
        let questionA = try questionMessage(sessionID: sessionA)
        let questionB = try questionMessage(sessionID: sessionB)
        let questionID = questionA.question.id
        #expect(questionB.question.id == questionID)
        var state = MachineState(
            endpoint: MachineEndpoint(host: "127.0.0.1", port: 18790),
            displayName: "Test"
        )
        state.questions = [questionA, questionB]

        let afterEmptySnapshot = MachineStore.reconcilingQuestionSnapshot(
            in: state,
            sessionId: sessionA,
            liveQuestionIDs: []
        )
        #expect(afterEmptySnapshot.questions == [questionB])

        let afterLiveSnapshot = MachineStore.reconcilingQuestionSnapshot(
            in: state,
            sessionId: sessionB,
            liveQuestionIDs: [questionID]
        )
        #expect(Set(afterLiveSnapshot.questions.map(\.sessionId)) == Set([sessionA, sessionB]))
        #expect(afterLiveSnapshot.questions.count == 2)
    }

    @Test func nativeQuestionComparisonsRequireSessionScope() throws {
        let packages = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let native = packages.appendingPathComponent("native")
        let questionComparison = try NSRegularExpression(
            pattern: #"\bquestion\.id\b\s*==|==\s*\bquestion\.id\b|\bquestionId\b\s*==|==\s*\bquestionId\b"#
        )
        let sessionComparison = try NSRegularExpression(pattern: #"\bsessionId\s*=="#)
        let exactMachineStateLookup = try NSRegularExpression(
            pattern: #"store\.machine\s*\(\s*withIdentifier:\s*machineID\s*\)\s*\?\.question\s*\(\s*sessionID:\s*sessionID\s*,\s*questionID:\s*questionID\s*\)"#
        )
        let rootViews: Set<String> = ["iPhone/PhoneLiveRootView.swift", "Mac/MacLiveRootView.swift"]

        for directoryName in ["iPhone", "Mac"] {
            let directory = native.appendingPathComponent(directoryName, isDirectory: true)
            let enumerator = try #require(
                FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil)
            )
            let sourceFiles = enumerator.compactMap { $0 as? URL }
                .filter { $0.pathExtension == "swift" }
                .sorted { $0.path < $1.path }
            #expect(!sourceFiles.isEmpty, "packages/native/\(directoryName) has no Swift source files")

            for sourceFile in sourceFiles {
                let relativePath = String(sourceFile.path.dropFirst(native.path.count + 1))
                let source = try String(contentsOf: sourceFile, encoding: .utf8)
                let nsSource = source as NSString
                let matches = questionComparison.matches(
                    in: source,
                    range: NSRange(location: 0, length: nsSource.length)
                )

                for match in matches {
                    var openBraces: [Int] = []
                    for index in 0..<match.range.location {
                        switch nsSource.character(at: index) {
                        case 123:
                            openBraces.append(index)
                        case 125:
                            _ = openBraces.popLast()
                        default:
                            break
                        }
                    }

                    guard let openingBrace = openBraces.last else {
                        let line = nsSource.substring(to: match.range.location).filter { $0 == "\n" }.count + 1
                        #expect(Bool(false), "\(relativePath):\(line) has a question id comparison outside a scoped predicate")
                        continue
                    }

                    var depth = 0
                    var closingBrace: Int?
                    braceScan: for index in openingBrace..<nsSource.length {
                        switch nsSource.character(at: index) {
                        case 123:
                            depth += 1
                        case 125:
                            depth -= 1
                            if depth == 0 {
                                closingBrace = index
                                break braceScan
                            }
                        default:
                            break
                        }
                    }

                    guard let closingBrace else {
                        let line = nsSource.substring(to: match.range.location).filter { $0 == "\n" }.count + 1
                        #expect(Bool(false), "\(relativePath):\(line) has an unclosed question predicate")
                        continue
                    }

                    let predicate = nsSource.substring(
                        with: NSRange(location: openingBrace + 1, length: closingBrace - openingBrace - 1)
                    )
                    let predicateSource = predicate as NSString
                    let hasSession = sessionComparison.firstMatch(
                        in: predicate,
                        range: NSRange(location: 0, length: predicateSource.length)
                    ) != nil
                    let line = nsSource.substring(to: match.range.location).filter { $0 == "\n" }.count + 1
                    #expect(hasSession, "\(relativePath):\(line) has a question id comparison without sessionId")
                }

                if rootViews.contains(relativePath) {
                    #expect(matches.isEmpty, "\(relativePath) must use MachineState's scoped lookup")
                    let helperMatches = exactMachineStateLookup.matches(
                        in: source,
                        range: NSRange(location: 0, length: nsSource.length)
                    )
                    #expect(helperMatches.count == 1, "\(relativePath) must pass machineID, sessionID, and questionID to MachineState")
                }
            }
        }
    }

    @Test func sameSessionIDOnTwoMachinesIsAddressedIndependently() async throws {
        let first = try listener(), second = try listener()
        defer { Darwin.close(first.0); Darwin.close(second.0) }
        let keys = [Curve25519.Signing.PrivateKey().publicKey.rawRepresentation,
                    Curve25519.Signing.PrivateKey().publicKey.rawRepresentation]
        let profiles = try zip(keys, [first.1, second.1]).map { key, port in
            MachineRouteProfile(machineID: try MachineIdentityVerifier.machineID(forPublicKey: key),
                routes: [MachineEndpoint(host: "127.0.0.1", port: port)], machinePublicKey: RelayCrypto.b64(key))
        }
        let store = MachineStore(profiles: profiles, identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.start(); defer { store.stop() }
        #expect(store.machines.count == 2)

        // The same question fixture, so both machines hold the same session id.
        let hello = try decode("hello_ack_legacy", as: HelloAckMessage.self)
        let question = try decode("question", as: QuestionMessage.self)
        var routes: [MachineEndpoint] = []
        for (index, key) in keys.enumerated() {
            let machine = store.machines[index]
            let route = try #require(store.connectionGenerations.keys.first { machine.routingRoutes.contains($0) })
            let generation = try #require(store.connectionGenerations[route])
            store.receive(.hello(hello, authorityPublicKey: key), from: route, generation: generation)
            store.receive(.question(question), from: route, generation: generation)
            routes.append(route)
        }
        let sessionID = question.sessionId
        let (a, b) = (store.machines[0].id, store.machines[1].id)
        #expect(a != b)
        #expect(store.ownedSessionRoutes[MachineSessionKey(machineID: a, sessionID: sessionID)] == routes[0])
        #expect(store.ownedSessionRoutes[MachineSessionKey(machineID: b, sessionID: sessionID)] == routes[1])
        #expect(store.ownedSessionRoutes.count == 2)

        // Loading on one machine leaves the other idle.
        store.loadTranscript(machineID: a, sessionId: sessionID)
        #expect(store.isLoadingTranscript(machineID: a, sessionID: sessionID))
        #expect(!store.isLoadingTranscript(machineID: b, sessionID: sessionID))
        store.loadTranscript(machineID: b, sessionId: sessionID)
        #expect(store.isLoadingTranscript(machineID: b, sessionID: sessionID))

        // The first machine finishing does not end the second machine's load.
        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("transcript_load_complete")) as? [String: Any])
        payload["sessionId"] = sessionID
        payload["requestId"] = try #require(store.transcriptLoadTimers[MachineSessionKey(machineID: a, sessionID: sessionID)]?.requestID)
        let sessionComplete = try JSONDecoder().decode(TranscriptLoadCompleteMessage.self,
            from: JSONSerialization.data(withJSONObject: payload))
        let generation = try #require(store.connectionGenerations[routes[0]])
        store.receive(.transcriptComplete(sessionComplete), from: routes[0], generation: generation)
        #expect(!store.isLoadingTranscript(machineID: a, sessionID: sessionID))
        #expect(store.isLoadingTranscript(machineID: b, sessionID: sessionID))

        // A machine that does not hold the session cannot borrow another machine's route.
        store.loadTranscript(machineID: "unknown-machine", sessionId: sessionID)
        #expect(!store.isLoadingTranscript(machineID: "unknown-machine", sessionID: sessionID))
    }

    private func errorMessage(details: [String: Any]) throws -> ErrorMessage {
        var payload = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("error")) as? [String: Any])
        payload["details"] = details
        return try JSONDecoder().decode(ErrorMessage.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    @Test func repeatedLoadIsNotEndedByTheOlderTimer() async throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.transcriptLoadTimeoutOverride = .milliseconds(300)
        store.ownedTranscriptSend = { _ in }
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        try await Task.sleep(for: .milliseconds(200))
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        // The first timer would have fired by now; the second load must still be running.
        try await Task.sleep(for: .milliseconds(200))
        #expect(store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
        try await Task.sleep(for: .milliseconds(400))
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
    }

    @Test func anErrorNamingARequestOrSessionEndsOnlyThatLoad() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let requestA = try #require(store.loadTranscript(machineID: fixture.ids.a, sessionId: sid))
        store.loadTranscript(machineID: fixture.ids.b, sessionId: sid)
        let generationA = try #require(store.connectionGenerations[fixture.routes[0]])
        let generationB = try #require(store.connectionGenerations[fixture.routes[1]])

        store.receive(.error(try errorMessage(details: ["requestId": "unrelated"])),
            from: fixture.routes[0], generation: generationA)
        #expect(store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
        store.receive(.error(try errorMessage(details: ["requestId": requestA])),
            from: fixture.routes[0], generation: generationA)
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
        #expect(store.isLoadingTranscript(machineID: fixture.ids.b, sessionID: sid))

        store.receive(.error(try errorMessage(details: ["sessionId": sid])),
            from: fixture.routes[1], generation: generationB)
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.b, sessionID: sid))
    }

    @Test func removingAMachineEndsItsLoadAndKeepsTheOthers() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        store.loadTranscript(machineID: fixture.ids.b, sessionId: sid)
        #expect(store.removeMachine(fixture.routes[0]))
        #expect(!store.isLoadingTranscript(machineID: fixture.ids.a, sessionID: sid))
        #expect(store.isLoadingTranscript(machineID: fixture.ids.b, sessionID: sid))
    }

    // MARK: Correlated outgoing outcomes (#1710)

    private func origin(_ fixture: TwoMachines, index: Int = 0, socket: UUID = UUID()) throws -> OutgoingOrigin {
        OutgoingOrigin(endpoint: fixture.routes[index],
            connection: try #require(fixture.store.connectionGenerations[fixture.routes[index]]), socket: socket)
    }

    private func refusal(session: String, message: String? = "m1", code: String = "PROMPT_WAITING") throws -> ErrorMessage {
        var payload = try #require(try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("error")) as? [String: Any])
        payload["code"] = code
        var details = ["sessionId": session]
        if let message { details["messageId"] = message }
        payload["details"] = details
        return try JSONDecoder().decode(ErrorMessage.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    /// OG-VIS round 2 (#1641): an error a machine's socket sent, such as a transcript refusal,
    /// is withdrawn when that machine is removed, and only then.
    @Test func removingAMachineWithdrawsTheErrorItsSocketSent() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let a = try origin(fixture), b = try origin(fixture, index: 1)
        store.receive(.error(try refusal(session: sid, message: nil, code: "NOT_FOUND")), from: a.endpoint, generation: a.connection)
        #expect(store.latestError?.code == "NOT_FOUND")
        #expect(store.removeMachine(b.endpoint))
        #expect(store.latestError?.code == "NOT_FOUND", "Another machine's removal keeps it")
        #expect(store.removeMachine(a.endpoint))
        #expect(store.latestError == nil, "The removed machine's error is withdrawn")
    }

    @Test func unavailableTransportPreservesDraftWithoutTrackingAnIntent() async throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        #expect(await !fixture.store.sendChat(machineID: fixture.ids.a, sessionId: fixture.sessionID, content: "hello"))
        #expect(fixture.store.outgoingMessages(machineID: fixture.ids.a, sessionID: fixture.sessionID).isEmpty)
        #expect(fixture.store.latestOperationError?.contains("unavailable") == true)
    }

    @Test func onlyAuthenticatedExactOriginMachineSessionAndMessageCanRefuse() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let a = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let b = store.sessionKey(machineID: fixture.ids.b, sessionID: sid)
        let source = try origin(fixture)
        let other = try origin(fixture, index: 1)
        store.trackOutgoing(key: a, id: "m1", content: "hello", origin: source)
        store.trackOutgoing(key: b, id: "m1", content: "hello", origin: other)
        let error = try refusal(session: sid)
        store.receive(.error(error), from: source.endpoint, generation: source.connection)
        store.receive(.error(error, chatOrigin: UUID()), from: source.endpoint, generation: source.connection)
        store.receive(.error(try refusal(session: "other"), chatOrigin: source.socket), from: source.endpoint, generation: source.connection)
        store.receive(.error(try refusal(session: sid, message: "other"), chatOrigin: source.socket), from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[a]?.items.first?.delivery == .sending)
        store.receive(.error(error, chatOrigin: source.socket), from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[a]?.items.first?.delivery == .refused)
        #expect(store.outgoingBySession[b]?.items.first?.delivery == .sending)
    }

    @Test func sessionOnlyErrorCannotAttributeOutcomeAndOldSocketCannotRefuseNewIntent() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try origin(fixture), replacement = try origin(fixture)
        store.trackOutgoing(key: key, id: "m1", content: "hello", origin: source)
        store.receive(.error(try refusal(session: sid, message: nil, code: "RELAY_DELIVERY_FAILED"), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[key]?.items.first?.delivery == .sending)
        #expect(store.latestError?.code == "RELAY_DELIVERY_FAILED")
        store.dismissOutgoing(presentationID: try #require(store.outgoingBySession[key]?.items.first?.presentationID))
        store.trackOutgoing(key: key, id: "m1", content: "new intent", origin: replacement)
        store.receive(.error(try refusal(session: sid), chatOrigin: source.socket), from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[key]?.items.first?.delivery == .sending)
    }

    private func acceptance(session: String, message: String, outcome: String = "accepted") throws -> UserInputResultMessage {
        var value = try #require(try JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("user_input_result")) as? [String: Any])
        value["sessionId"] = session
        value["messageId"] = message
        value["outcome"] = outcome
        return try JSONDecoder().decode(UserInputResultMessage.self, from: JSONSerialization.data(withJSONObject: value))
    }

    /// Tracks one message on machine A's route, handed off, on a store whose daemon lists `capabilities`.
    private func handedOff(_ fixture: TwoMachines, id: String = "m1", content: String = "hello",
                           socket: UUID = UUID()) throws -> OutgoingOrigin {
        let store = fixture.store
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: fixture.sessionID)
        let source = try origin(fixture, socket: socket)
        store.trackOutgoing(key: key, id: id, content: content, origin: source)
        let groupID = try #require(store.outgoingBySession[key]?.items.first { $0.id == id }?.groupID)
        _ = store.recordOutgoingSendResult(.handedOff, groupID: groupID, messageID: id, origin: source)
        return source
    }

    @Test func aDaemonListingChatAcceptanceReadsInProgressUntilItsResultFromTheExactOriginSettlesTheMessage() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let a = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let b = store.sessionKey(machineID: fixture.ids.b, sessionID: sid)
        let source = try handedOff(fixture, id: "m1")
        let other = try origin(fixture, index: 1)
        store.trackOutgoing(key: a, id: "m2", content: "hello", origin: source)
        store.trackOutgoing(key: b, id: "m1", content: "hello", origin: other)
        let pending = try #require(store.outgoingBySession[a]?.items.first)
        #expect(pending.awaitsAcceptance)
        #expect(RemiOutgoingState(message: pending) == .awaitingAgent)

        let result = try acceptance(session: sid, message: "m1")
        // No authenticated origin, a different socket, or another session's id: nothing changes.
        store.receive(.userInputResult(result), from: source.endpoint, generation: source.connection)
        store.receive(.userInputResult(result, chatOrigin: UUID()), from: source.endpoint, generation: source.connection)
        store.receive(.userInputResult(try acceptance(session: "other", message: "m1"), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[a]?.items.map(\.delivery) == [.handedOff, .sending])

        store.receive(.userInputResult(result, chatOrigin: source.socket), from: source.endpoint, generation: source.connection)
        // Settled, and still shown, as an ordinary sent bubble, until the transcript shows it.
        let accepted = try #require(store.outgoingBySession[a]?.items.first)
        #expect(accepted.delivery == .accepted)
        #expect(RemiTranscriptEntry(outgoing: accepted) == .user(id: accepted.presentationID, text: "hello"))
        #expect(store.outgoingBySession[a]?.items.map(\.id) == ["m1", "m2"])
        #expect(store.outgoingBySession[b]?.items.map(\.delivery) == [.sending])
        // A repeat changes nothing; a result after dismissal finds nothing.
        store.receive(.userInputResult(result, chatOrigin: source.socket), from: source.endpoint, generation: source.connection)
        store.dismissOutgoing(presentationID: accepted.presentationID)
        store.receive(.userInputResult(result, chatOrigin: source.socket), from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[a]?.items.map(\.id) == ["m2"])
    }

    @Test func anAcceptedMessageLeavesOnceTheTranscriptShowsItNoEarlierThanItWasSent() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try handedOff(fixture, id: "m1", content: "run the tests")
        let sent = try #require(store.outgoingBySession[key]?.items.first).createdAt
        let accept = { store.receive(.userInputResult(try self.acceptance(session: sid, message: "m1"), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection) }
        try accept()
        func live(_ text: String, role: String, at: Date, uuid: String) throws {
            store.receive(.transcript(try transcriptContent(sessionID: sid, text: text, role: role, entryUuid: uuid, createdAt: at)),
                from: source.endpoint, generation: source.connection)
        }
        // None of these is that message's own entry: another text, the agent's role, an entry older
        // than the clock skew allows.
        try live("something else", role: "user", at: sent.addingTimeInterval(1), uuid: "e1")
        try live("run the tests", role: "assistant", at: sent.addingTimeInterval(1), uuid: "e2")
        try live("run the tests", role: "user", at: sent.addingTimeInterval(-3600), uuid: "e3")
        #expect(store.outgoingBySession[key]?.items.map(\.delivery) == [.accepted])
        // The user entry with the same text, after it was sent, settles the display.
        try live(" run the tests\n", role: "user", at: sent.addingTimeInterval(2), uuid: "e4")
        #expect(store.outgoingBySession[key] == nil)
        #expect(store.outgoingHistory.isEmpty)
    }

    @Test func anAcceptanceThatArrivesAfterTheTranscriptEntryIsReconciledAtOnce() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try handedOff(fixture, id: "m1", content: "hello")
        let sent = try #require(store.outgoingBySession[key]?.items.first).createdAt
        store.receive(.transcript(try transcriptContent(sessionID: sid, text: "hello", role: "user", entryUuid: "early",
            createdAt: sent.addingTimeInterval(1))), from: source.endpoint, generation: source.connection)
        // The entry alone proves nothing about delivery.
        #expect(store.outgoingBySession[key]?.items.map(\.delivery) == [.handedOff])
        store.receive(.userInputResult(try acceptance(session: sid, message: "m1"), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[key] == nil)
    }

    @Test func withNoTranscriptAnAcceptedMessageStaysUntilDismissed() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try handedOff(fixture, id: "m1")
        store.receive(.userInputResult(try acceptance(session: sid, message: "m1"), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection)
        #expect(store.transcriptsBySession[key] == nil)
        #expect(store.outgoingBySession[key]?.items.map(\.delivery) == [.accepted])
        store.dismissOutgoing(presentationID: try #require(store.outgoingBySession[key]?.items.first?.presentationID))
        #expect(store.outgoingBySession[key] == nil)
    }

    @Test func aFullSessionGivesUpAnAcceptedMessageBeforeRefusingANewSend() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try origin(fixture)
        for index in 0..<OutgoingMessages.limit {
            #expect(store.trackOutgoing(key: key, id: "m\(index)", content: "t\(index)", origin: source))
        }
        // Full of unsettled messages: refused, as before.
        #expect(!store.trackOutgoing(key: key, id: "overflow", content: "x", origin: source))
        store.receive(.userInputResult(try acceptance(session: sid, message: "m0"), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection)
        #expect(store.trackOutgoing(key: key, id: "next", content: "x", origin: source))
        let ids = try #require(store.outgoingBySession[key]?.items.map(\.id))
        #expect(!ids.contains("m0") && ids.contains("m1") && ids.last == "next")
    }

    /// Accepts message `id` of `session` on `source`, as the daemon's result does.
    private func accept(_ fixture: TwoMachines, session: String? = nil, id: String, source: OutgoingOrigin) throws {
        fixture.store.receive(.userInputResult(try acceptance(session: session ?? fixture.sessionID, message: id), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection)
    }

    @Test func oneTranscriptEntryRetiresOnlyTheOldestOfTwoIdenticalAcceptedMessages() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try handedOff(fixture, id: "m1", content: "again")
        _ = try handedOff(fixture, id: "m2", content: "again", socket: source.socket)
        try accept(fixture, id: "m1", source: source)
        try accept(fixture, id: "m2", source: source)
        let sent = try #require(store.outgoingBySession[key]?.items.first).createdAt
        func entry(_ uuid: String) throws {
            store.receive(.transcript(try transcriptContent(sessionID: sid, text: "again", role: "user", entryUuid: uuid,
                createdAt: sent.addingTimeInterval(1))), from: source.endpoint, generation: source.connection)
        }
        try entry("first")
        #expect(store.outgoingBySession[key]?.items.map(\.id) == ["m2"])
        // A re-sent update of the same entry shows nothing more.
        try entry("first")
        #expect(store.outgoingBySession[key]?.items.map(\.id) == ["m2"])
        try entry("second")
        #expect(store.outgoingBySession[key] == nil)
    }

    @Test func anEntryThatArrivedBeforeTheMessageWasSentNeverRetiresIt() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let route = fixture.routes[0], generation = try #require(store.connectionGenerations[route])
        // The same words typed at the terminal a moment ago, already shown by the transcript.
        store.receive(.transcript(try transcriptContent(sessionID: sid, text: "run it", role: "user", entryUuid: "terminal",
            createdAt: Date())), from: route, generation: generation)
        let source = try handedOff(fixture, id: "m1", content: "run it")
        try accept(fixture, id: "m1", source: source)
        #expect(store.outgoingBySession[key]?.items.map(\.delivery) == [.accepted])
        // Its own entry, which arrives afterwards, does.
        store.receive(.transcript(try transcriptContent(sessionID: sid, text: "run it", role: "user", entryUuid: "own",
            createdAt: Date())), from: route, generation: generation)
        #expect(store.outgoingBySession[key] == nil)
    }

    @Test func anEndedSessionConnectionDropsItsAcceptedMessagesAndKeepsTheOthers() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let parent = fixture.routes[0]
        let child = MachineEndpoint(host: "127.0.0.1", port: parent.port + 1000)
        let childGeneration = store.ownedAdoptChild(child, parent: parent)
        store.receive(.hello(try helloAck(capabilities: ["chat_acceptance"])), from: child, generation: childGeneration)
        let ended = store.sessionKey(machineID: fixture.ids.a, sessionID: "ended-session")
        let other = store.sessionKey(machineID: fixture.ids.a, sessionID: "other-session")
        store.routeBySession[ended] = child
        store.routeBySession[other] = parent
        let childSource = OutgoingOrigin(endpoint: child, connection: childGeneration, socket: UUID())
        let parentSource = try origin(fixture)
        store.trackOutgoing(key: ended, id: "a", content: "x", origin: childSource)
        store.trackOutgoing(key: ended, id: "b", content: "y", origin: childSource)
        store.trackOutgoing(key: other, id: "c", content: "z", origin: parentSource)
        try accept(fixture, session: "ended-session", id: "a", source: childSource)
        try accept(fixture, session: "other-session", id: "c", source: parentSource)
        #expect(store.outgoingBySession[ended]?.items.map(\.delivery) == [.accepted, .sending])
        // The session's own connection ends: the unsettled message stays for recovery; the proven one goes.
        store.receive(.stopped, from: child, generation: childGeneration)
        #expect(store.outgoingBySession[ended]?.items.map(\.id) == ["b"])
        #expect(store.outgoingBySession[other]?.items.map(\.delivery) == [.accepted])
    }

    @Test func anAcceptedMessageIsEvictedOnlyWhenThatMakesTheNewSendFit() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let source = try origin(fixture)
        let full = store.sessionKey(machineID: fixture.ids.a, sessionID: "full")
        let elsewhere = store.sessionKey(machineID: fixture.ids.a, sessionID: "elsewhere")
        for index in 0..<OutgoingMessages.limit { #expect(store.trackOutgoing(key: full, id: "f\(index)", content: "t", origin: source)) }
        store.trackOutgoing(key: elsewhere, id: "keep", content: "k", origin: source)
        try accept(fixture, session: "elsewhere", id: "keep", source: source)
        // The full session holds only unsettled rows: the accepted row elsewhere would not help.
        #expect(!store.trackOutgoing(key: full, id: "refused", content: "x", origin: source))
        #expect(store.outgoingBySession[elsewhere]?.items.map(\.delivery) == [.accepted])
        #expect(store.outgoingBySession[full]?.items.count == OutgoingMessages.limit)
        // Settling one of its own makes room.
        try accept(fixture, session: "full", id: "f0", source: source)
        #expect(store.trackOutgoing(key: full, id: "fits", content: "x", origin: source))
        #expect(store.outgoingBySession[full]?.items.map(\.id).contains("f0") == false)
        #expect(store.outgoingBySession[elsewhere]?.items.map(\.delivery) == [.accepted])
    }

    @Test func theGlobalRowBoundEvictsAnAcceptedRowOnlyWhenOneExists() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let source = try origin(fixture)
        func key(_ index: Int) -> MachineSessionKey { store.sessionKey(machineID: fixture.ids.a, sessionID: "s\(index)") }
        var added = 0
        for session in 0...10 {
            for row in 0..<(session < 10 ? OutgoingMessages.limit : MachineStore.outgoingRowLimit - 10 * OutgoingMessages.limit) {
                #expect(store.trackOutgoing(key: key(session), id: "m\(row)", content: "t", origin: source))
                added += 1
            }
        }
        #expect(added == MachineStore.outgoingRowLimit)
        #expect(!store.trackOutgoing(key: key(11), id: "new", content: "x", origin: source))
        #expect(store.outgoingCount == MachineStore.outgoingRowLimit)
        try accept(fixture, session: "s3", id: "m7", source: source)
        #expect(store.trackOutgoing(key: key(11), id: "new", content: "x", origin: source))
        #expect(store.outgoingCount == MachineStore.outgoingRowLimit)
        #expect(store.outgoingBySession[key(3)]?.items.map(\.id).contains("m7") == false)
    }

    @Test func theSessionCountBoundEvictsOnlyAnAcceptedRowThatFreesASession() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let source = try origin(fixture)
        func key(_ index: Int) -> MachineSessionKey { store.sessionKey(machineID: fixture.ids.a, sessionID: "s\(index)") }
        for session in 0..<MachineStore.outgoingSessionLimit {
            #expect(store.trackOutgoing(key: key(session), id: "m", content: "t", origin: source))
        }
        // One more row in s5 makes its accepted row no longer the session's only one.
        #expect(store.trackOutgoing(key: key(5), id: "second", content: "t", origin: source))
        try accept(fixture, session: "s5", id: "m", source: source)
        #expect(!store.trackOutgoing(key: key(64), id: "new", content: "x", origin: source))
        #expect(store.outgoingBySession[key(5)]?.items.map(\.id) == ["m", "second"])
        // A session whose only row is accepted frees its slot.
        try accept(fixture, session: "s9", id: "m", source: source)
        #expect(store.trackOutgoing(key: key(64), id: "new", content: "x", origin: source))
        #expect(store.outgoingBySession[key(9)] == nil)
        #expect(store.outgoingBySession[key(5)]?.items.map(\.id) == ["m", "second"])
    }

    @Test func aDaemonWithoutTheCapabilityKeepsTheWarningCopy() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: fixture.sessionID)
        _ = try handedOff(fixture)
        let pending = try #require(store.outgoingBySession[key]?.items.first)
        #expect(!pending.awaitsAcceptance)
        #expect(RemiOutgoingState(message: pending) == .handedOff)
    }

    @Test func aSecondConnectionWhoseAckLacksTheCapabilityNeverReadsAsAwaiting() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let first = try handedOff(fixture, id: "m1")
        #expect(store.outgoingBySession[key]?.items.first?.awaitsAcceptance == true)
        // A reconnect: a new socket generation whose ack lists nothing.
        let route = fixture.routes[0]
        store.ownedReplaceConnectionGeneration(route)
        let generation = try #require(store.connectionGenerations[route])
        store.receive(.hello(try helloAck(capabilities: nil)), from: route, generation: generation)
        let second = try handedOff(fixture, id: "m2")
        #expect(second.connection == generation)
        // The profile's namespace changes with an ack that names no authority, so read every retained row.
        let items = store.outgoingHistory.flatMap(\.messages).sorted { $0.createdAt < $1.createdAt }
        #expect(items.map(\.id) == ["m1", "m2"])
        #expect(items.map(\.awaitsAcceptance) == [true, false])
        #expect(items.map(\.delivery) == [.handedOff, .handedOff])
        #expect(RemiOutgoingState(message: items[1]) == .handedOff)
        // The old generation's result is from a connection that no longer exists.
        store.receive(.userInputResult(try acceptance(session: sid, message: "m1"), chatOrigin: first.socket),
            from: first.endpoint, generation: first.connection)
        #expect(store.outgoingHistory.flatMap(\.messages).map(\.delivery) == [.handedOff, .handedOff])
    }

    @Test func theReceiptDeadlineEndsASendingMessageButNotAHandedOffOneAwaitingAcceptance() async throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.outgoingUncertaintyDelay = .milliseconds(30)
        store.outgoingAcceptanceDelay = .milliseconds(400)
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        // A fresh socket generation, so the fixture's real (failing) connection cannot mark these lost.
        let route = fixture.routes[0]
        store.ownedReplaceConnectionGeneration(route)
        store.receive(.hello(try helloAck(capabilities: ["chat_acceptance"])), from: route,
            generation: try #require(store.connectionGenerations[route]))
        let source = try origin(fixture)
        store.trackOutgoing(key: key, id: "never-handed-off", content: "a", origin: source)
        store.trackOutgoing(key: key, id: "handed-off", content: "b", origin: source)
        let groupID = try #require(store.outgoingBySession[key]?.items.first?.groupID)
        _ = store.recordOutgoingSendResult(.handedOff, groupID: groupID, messageID: "handed-off", origin: source)
        try await Task.sleep(for: .milliseconds(150))
        // Past the receipt deadline: the unsent one is uncertain; the handed-off one is still in progress.
        #expect(store.outgoingBySession[key]?.items.map(\.delivery) == [.uncertain, .handedOff])
        try await Task.sleep(for: .milliseconds(500))
        #expect(store.outgoingBySession[key]?.items.map(\.delivery) == [.uncertain, .uncertain])
    }

    @Test func anUnconfirmedMessageBecomesUncertainAfterTheWaitAndALateResultStillClearsIt() async throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        store.outgoingAcceptanceDelay = .milliseconds(20)
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try handedOff(fixture, id: "m1")
        try await Task.sleep(for: .milliseconds(80))
        let uncertain = try #require(store.outgoingBySession[key]?.items.first)
        #expect(uncertain.delivery == .uncertain)
        #expect(RemiOutgoingState(message: uncertain) == .uncertain)
        store.receive(.userInputResult(try acceptance(session: sid, message: "m1"), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[key]?.items.map(\.delivery) == [.accepted])
    }

    @Test func aRefusedMessageIsNotSettledByAResult() throws {
        let fixture = try twoMachines(helloCapabilities: ["chat_acceptance"])
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try origin(fixture)
        store.trackOutgoing(key: key, id: "m1", content: "hello", origin: source)
        store.receive(.error(try refusal(session: sid), chatOrigin: source.socket), from: source.endpoint, generation: source.connection)
        store.receive(.userInputResult(try acceptance(session: sid, message: "m1"), chatOrigin: source.socket),
            from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[key]?.items.first?.delivery == .refused)
    }

    @Test func matchingTranscriptTextNeverConfirmsAnIntent() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try origin(fixture)
        store.trackOutgoing(key: key, id: "m1", content: "hello", origin: source)
        store.receive(.transcript(try transcriptContent(sessionID: sid, text: "hello", role: "user", entryUuid: "live")),
            from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[key]?.items.first?.content == "hello")
        #expect(store.outgoingBySession[key]?.items.first?.delivery == .sending)
    }

    @Test func missingReceiptBecomesUncertainWithoutEviction() async throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store
        store.outgoingUncertaintyDelay = .milliseconds(20)
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: fixture.sessionID)
        store.trackOutgoing(key: key, id: "m1", content: "hello", origin: try origin(fixture))
        try await Task.sleep(for: .milliseconds(60))
        #expect(store.outgoingBySession[key]?.items.first?.delivery == .uncertain)
        let groupID = try #require(store.outgoingBySession[key]?.items.first?.groupID)
        let wrong = OutgoingGroupID(profile: OutgoingProfileScope(profileLifetime: UUID(), authenticatedAuthority: nil), sessionID: fixture.sessionID)
        store.dismissOutgoing(groupID: wrong, messageID: "m1")
        #expect(store.outgoingBySession[key]?.items.count == 1)
        store.dismissOutgoing(groupID: groupID, messageID: "m1")
        #expect(store.outgoingBySession[key] == nil)
    }
    @Test func replayUpdatesAndRepeatedTextAllPreserveEveryIntent() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let source = try origin(fixture)
        store.ownedTranscriptSend = { _ in }
        store.trackOutgoing(key: key, id: "m1", content: "yes", origin: source)
        store.trackOutgoing(key: key, id: "m2", content: "yes", origin: source)
        store.loadTranscript(machineID: fixture.ids.a, sessionId: sid)
        for (entry, role) in [("old", "user"), ("old", "user"), ("reply", "assistant"), ("new", "user")] {
            store.receive(.transcript(try transcriptContent(sessionID: sid, text: " yes\n", role: role, entryUuid: entry)),
                from: source.endpoint, generation: source.connection)
        }
        #expect(store.outgoingBySession[key]?.items.map(\.id) == ["m1", "m2"])
    }

    @Test func sessionTerminationKeepsOutcomesUntilExplicitDismissal() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let key = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        store.trackOutgoing(key: key, id: "m1", content: "hello", origin: try origin(fixture))
        store.sessionByKillRequest["kill-1"] = key
        var payload = try #require(try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("kill_session_response")) as? [String: Any])
        payload["requestId"] = "kill-1"
        let result = try JSONDecoder().decode(KillSessionResponseMessage.self, from: JSONSerialization.data(withJSONObject: payload))
        let source = try origin(fixture)
        store.receive(.killSessionResponse(result), from: source.endpoint, generation: source.connection)
        #expect(store.outgoingBySession[key]?.items.first?.content == "hello")
    }

    @Test func removedMachineRetainsRecoverableTextAndDismissalIsMachineScoped() throws {
        let fixture = try twoMachines()
        defer { fixture.store.stop(); fixture.sockets.forEach { Darwin.close($0) } }
        let store = fixture.store, sid = fixture.sessionID
        let a = store.sessionKey(machineID: fixture.ids.a, sessionID: sid)
        let b = store.sessionKey(machineID: fixture.ids.b, sessionID: sid)
        store.trackOutgoing(key: a, id: "same-message", content: "A recovery", origin: try origin(fixture))
        store.trackOutgoing(key: b, id: "same-message", content: "B recovery", origin: try origin(fixture, index: 1))
        #expect(store.removeMachine(fixture.routes[0]))
        #expect(store.outgoingHistory.first { $0.key == a }?.messages.first?.content == "A recovery")
        #expect(store.outgoingHistory.first { $0.key == a }?.messages.first?.delivery == .uncertain)
        let groupB = try #require(store.outgoingHistory.first { $0.key == b })
        store.dismissOutgoing(groupID: groupB.id, messageID: "same-message")
        #expect(store.outgoingHistory.map(\.key) == [a])
        #expect(store.outgoingHistory.first?.messages.first?.content == "A recovery")
    }

    @Test func globalRowAndSessionLimitsRefuseWithoutEviction() throws {
        let store = MachineStore(endpoints: [], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        let source = OutgoingOrigin(endpoint: MachineEndpoint(host: "127.0.0.1", port: 18790), connection: UUID(), socket: UUID())
        let scope = OutgoingProfileScope(profileLifetime: UUID(), authenticatedAuthority: nil)
        for index in 0..<MachineStore.outgoingRowLimit {
            let key = MachineSessionKey(machineID: "owned-machine", sessionID: "session-\(index / 50)")
            let tracked = store.trackOutgoing(key: key, id: "m-\(index)", content: "retained", origin: source, scope: scope)
            #expect(tracked)
        }
        let overflow = store.trackOutgoing(key: MachineSessionKey(machineID: "owned-machine", sessionID: "new"),
            id: "overflow", content: "draft", origin: source, scope: scope)
        #expect(!overflow)
        #expect(store.outgoingCount == 512)
        #expect(store.outgoingHistory.flatMap(\.messages).contains { $0.id == "m-0" })
        for group in store.outgoingHistory {
            for message in group.messages {
                store.dismissOutgoing(groupID: group.id, messageID: message.id)
            }
        }
        for index in 0..<MachineStore.outgoingSessionLimit {
            let tracked = store.trackOutgoing(key: MachineSessionKey(machineID: "owned-machine", sessionID: "session-\(index)"),
                id: "m", content: "retained", origin: source, scope: scope)
            #expect(tracked)
        }
        let extra = MachineSessionKey(machineID: "owned-machine", sessionID: "session-65")
        let sessionOverflow = store.trackOutgoing(key: extra, id: "m", content: "draft", origin: source, scope: scope)
        #expect(!sessionOverflow)
        #expect(store.outgoingHistory.count == 64)
        store.dismissOutgoing(groupID: OutgoingGroupID(profile: scope, sessionID: "session-0"), messageID: "m")
        let afterDismiss = store.trackOutgoing(key: extra, id: "m", content: "explicit new intent", origin: source, scope: scope)
        #expect(afterDismiss)
        #expect(store.outgoingHistory.count == 64)
    }

}
