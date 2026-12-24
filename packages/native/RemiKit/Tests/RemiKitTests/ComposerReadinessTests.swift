import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

/// Verifies `SessionChatMode` decoding, unknown-value forward compatibility, legacy fallback,
/// and `UnifiedComposerReadiness` across Direct and Relay routes.
struct ComposerReadinessTests {
    private func decodeHello(_ overrides: [String: Any]) throws -> HelloAckMessage {
        var payload = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("hello_ack_accepts_typed_chat")) as? [String: Any])
        for (key, value) in overrides {
            if value is NSNull {
                payload.removeValue(forKey: key)
            } else {
                payload[key] = value
            }
        }
        return try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    private func decodeSession(_ overrides: [String: Any]) throws -> DiscoverableSession {
        var payload = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("session_list_response_accepts_typed_chat")) as? [String: Any])
        var sessions = try #require(payload["sessions"] as? [[String: Any]])
        var row = try #require(sessions.first)
        for (key, value) in overrides {
            if value is NSNull {
                row.removeValue(forKey: key)
            } else {
                row[key] = value
            }
        }
        sessions[0] = row
        payload["sessions"] = sessions
        let list = try JSONDecoder().decode(
            SessionListResponse.self, from: JSONSerialization.data(withJSONObject: payload))
        return try #require(list.sessions.first)
    }

    @Test func decodesAllThreeChatModesOnHelloAckAndSession() throws {
        let pairs: [(String, SessionChatMode)] = [
            ("pty_guarded", .ptyGuarded),
            ("structured", .structured),
            ("read_only", .readOnly),
        ]
        #expect(SessionChatMode.allCases.count == 3)
        for (wire, expected) in pairs {
            let ack = try decodeHello(["chatMode": wire])
            #expect(ack.chatMode == expected)
            #expect(ack.effectiveChatMode == expected)

            let session = try decodeSession(["chatMode": wire])
            #expect(session.chatMode == expected)
            #expect(session.effectiveChatMode == expected)
        }
    }

    @Test func unknownWireChatModeDecodesSafelyToNilAndFallsBack() throws {
        let retiredAcpAck = try decodeHello([
            "harness": "agy",
            "acceptsTypedChat": true,
            "chatMode": "acp_prompt",
        ])
        #expect(retiredAcpAck.chatMode == nil)
        #expect(retiredAcpAck.effectiveChatMode == .readOnly)

        let ack = try decodeHello([
            "harness": "agy",
            "acceptsTypedChat": true,
            "chatMode": "future_chat_mode_v9",
        ])
        #expect(ack.chatMode == nil)
        #expect(ack.effectiveChatMode == .readOnly)

        let session = try decodeSession([
            "harness": "claude",
            "acceptsTypedChat": true,
            "chatMode": "future_chat_mode_v9",
        ])
        #expect(session.chatMode == nil)
        #expect(session.effectiveChatMode == .ptyGuarded)
    }

    @Test func legacyFallbackMatchesSharedProtocolContract() {
        #expect(SessionChatMode.legacy(harness: nil, acceptsTypedChat: nil) == .ptyGuarded)
        #expect(SessionChatMode.legacy(harness: nil, acceptsTypedChat: true) == .ptyGuarded)
        #expect(SessionChatMode.legacy(harness: nil, acceptsTypedChat: false) == .readOnly)
        #expect(SessionChatMode.legacy(harness: "claude", acceptsTypedChat: nil) == .ptyGuarded)
        #expect(SessionChatMode.legacy(harness: "claude", acceptsTypedChat: false) == .readOnly)
        #expect(SessionChatMode.legacy(harness: "codex", acceptsTypedChat: nil) == .structured)
        #expect(SessionChatMode.legacy(harness: "codex", acceptsTypedChat: true) == .structured)
        #expect(SessionChatMode.legacy(harness: "codex", acceptsTypedChat: false) == .readOnly)
        #expect(SessionChatMode.legacy(harness: "agy", acceptsTypedChat: nil) == .readOnly)
        #expect(SessionChatMode.legacy(harness: "agy", acceptsTypedChat: false) == .readOnly)
        #expect(SessionChatMode.legacy(harness: "agy", acceptsTypedChat: true) == .readOnly)
        #expect(SessionChatMode.legacy(harness: "opencode", acceptsTypedChat: true) == .ptyGuarded)
        #expect(SessionChatMode.legacy(harness: "opencode", acceptsTypedChat: false) == .readOnly)
        #expect(SessionChatMode.legacy(harness: "opencode", acceptsTypedChat: nil) == .readOnly)
    }

    @Test func unifiedProjectionHandlesAllThreeModesAcrossDirectAndRelay() {
        // pty_guarded: requires connected transport and non-queued attachment
        #expect(UnifiedComposerReadiness.project(
            chatMode: .ptyGuarded, routeMode: .direct, connectionState: .connected, isLiveSession: true,
            isQueued: false, acceptsTypedChat: true, structuredState: nil
        ) == .ready(chatMode: .ptyGuarded, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .ptyGuarded, routeMode: .direct, connectionState: .offline, isLiveSession: true,
            isQueued: false, acceptsTypedChat: true, structuredState: nil
        ) == .unavailable(chatMode: .ptyGuarded, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .ptyGuarded, routeMode: .direct, connectionState: .connecting, isLiveSession: true,
            isQueued: false, acceptsTypedChat: true, structuredState: nil
        ) == .connecting(chatMode: .ptyGuarded, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .ptyGuarded, routeMode: .direct, connectionState: .connected, isLiveSession: true,
            isQueued: true, acceptsTypedChat: true, structuredState: nil
        ) == .readOnly(chatMode: .ptyGuarded, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .ptyGuarded, routeMode: .relay, connectionState: .connected, isLiveSession: false,
            isQueued: false, acceptsTypedChat: true, structuredState: nil
        ) == .readOnly(chatMode: .ptyGuarded, routeMode: .relay))

        // structured
        #expect(UnifiedComposerReadiness.project(
            chatMode: .structured, routeMode: .relay, connectionState: .connected, isLiveSession: true,
            isQueued: false, acceptsTypedChat: true, structuredState: .waitingForThread
        ) == .waitingForThread(chatMode: .structured, routeMode: .relay))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .structured, routeMode: .direct, connectionState: .connected, isLiveSession: true,
            isQueued: false, acceptsTypedChat: true, structuredState: .ready
        ) == .ready(chatMode: .structured, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .structured, routeMode: .direct, connectionState: .connected, isLiveSession: true,
            isQueued: false, acceptsTypedChat: true, structuredState: .needsReconnect
        ) == .needsReconnect(chatMode: .structured, routeMode: .direct))

        // read_only (Agy PTY and non-writable sessions on Direct and Relay)
        #expect(UnifiedComposerReadiness.project(
            chatMode: .readOnly, routeMode: .direct, connectionState: .connected, isLiveSession: true,
            isQueued: false, acceptsTypedChat: false, structuredState: nil
        ) == .readOnly(chatMode: .readOnly, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .readOnly, routeMode: .relay, connectionState: .connected, isLiveSession: true,
            isQueued: false, acceptsTypedChat: false, structuredState: nil
        ) == .readOnly(chatMode: .readOnly, routeMode: .relay))

        // Conflicting wire fields on agy stay strictly read_only on Direct and Relay.
        for route in [ComposerRouteMode.direct, .relay] {
            for conflicting in [SessionChatMode.ptyGuarded, .structured] {
                for flag in [false, true, nil] as [Bool?] {
                    #expect(UnifiedComposerReadiness.project(
                        chatMode: conflicting, routeMode: route, harness: "agy",
                        connectionState: .connected, isLiveSession: true, isQueued: false,
                        acceptsTypedChat: flag, structuredState: .ready
                    ) == .readOnly(chatMode: .readOnly, routeMode: route))
                }
            }
        }
    }

    @MainActor @Test func storeEnforcesAgyReadOnlyAgainstConflictingWireChatModeOnDirectAndRelay() throws {
        let direct = MachineEndpoint(host: "192.0.2.27", port: 28027)
        let pin = try RelayMachinePin(
            relayURL: "wss://relay.example.test",
            machinePublicKey: Data(repeating: 9, count: 32).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        )
        let relay = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(
            endpoints: [direct, relay], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }

        for (endpoint, expectedRoute) in [(direct, ComposerRouteMode.direct), (relay, ComposerRouteMode.relay)] {
            let machine = try #require(store.machines.first { $0.endpoint == endpoint })
            let generation = try #require(store.connectionGenerations[endpoint])
            let hubAck = try decodeHello([
                "sessionId": NSNull(),
                "harness": NSNull(),
                "acceptsTypedChat": NSNull(),
                "chatMode": NSNull(),
            ])
            store.ownedObserveParentHello(endpoint, key: nil)
            store.receive(.hello(hubAck), from: endpoint, generation: generation)

            let conflictingRow = try decodeSession([
                "sessionId": "conflicting-agy-\(expectedRoute.rawValue)",
                "harness": "agy",
                "acceptsTypedChat": false,
                "chatMode": "pty_guarded",
                "wsPort": endpoint.port,
            ])
            let list = SessionListResponse(
                type: "session_list_response",
                id: "list-conflict-\(expectedRoute.rawValue)",
                timestamp: "2026-12-21T00:00:00.000Z",
                sessions: [conflictingRow],
                requestId: "req-conflict-\(expectedRoute.rawValue)",
                daemonPorts: nil,
                machine: nil
            )
            store.receive(.sessions(list), from: endpoint, generation: generation)
            let row = try #require(store.machine(withIdentifier: machine.id)?.sessions.first)
            #expect(store.composerReadiness(machineID: machine.id, session: row)
                == .readOnly(chatMode: .readOnly, routeMode: expectedRoute))
            #expect(!store.nativeChatAvailable(machineID: machine.id, session: row))
        }
    }

    @MainActor @Test func storeRequiresConnectedNonQueuedTransportForPtyGuardedAndMatchesLegacyCodexOmission() throws {
        let endpoint = MachineEndpoint(host: "192.0.2.26", port: 28026)
        let store = MachineStore(
            endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let machineID = try #require(store.machines.first?.id)
        let generation = try #require(store.connectionGenerations[endpoint])

        // Offline Claude pty_guarded row is unavailable until connected.
        let claudeRow = try decodeSession([
            "sessionId": "fixture-session-id",
            "harness": "claude",
            "acceptsTypedChat": true,
            "chatMode": "pty_guarded",
            "wsPort": endpoint.port,
        ])
        let legacyCodexReadOnly = try decodeSession([
            "sessionId": "legacy-codex-id",
            "harness": "codex",
            "acceptsTypedChat": false,
            "chatMode": NSNull(),
            "wsPort": endpoint.port,
        ])
        let list = SessionListResponse(
            type: "session_list_response",
            id: "list-pty-1",
            timestamp: "2026-12-21T00:00:00.000Z",
            sessions: [claudeRow, legacyCodexReadOnly],
            requestId: "req-pty-1",
            daemonPorts: nil,
            machine: nil
        )
        store.receive(.sessions(list), from: endpoint, generation: generation)
        let offlineClaude = try #require(store.machines.first?.sessions.first { $0.sessionId == "fixture-session-id" })
        #expect(store.composerReadiness(machineID: machineID, session: offlineClaude)
            == .unavailable(chatMode: .ptyGuarded, routeMode: .direct))
        #expect(!store.nativeChatAvailable(machineID: machineID, session: offlineClaude))

        // Queued hello_ack makes pty_guarded read-only even once connected.
        let queuedAck = try decodeHello([
            "sessionId": "fixture-session-id",
            "harness": "claude",
            "acceptsTypedChat": true,
            "chatMode": "pty_guarded",
            "attachState": "queued",
        ])
        store.ownedObserveParentHello(endpoint, key: nil)
        store.receive(.hello(queuedAck), from: endpoint, generation: generation)
        let queuedClaude = try #require(store.machines.first?.sessions.first { $0.sessionId == "fixture-session-id" })
        #expect(store.composerReadiness(machineID: machineID, session: queuedClaude)
            == .readOnly(chatMode: .ptyGuarded, routeMode: .direct))
        #expect(!store.nativeChatAvailable(machineID: machineID, session: queuedClaude))

        // Promoted attached hello_ack makes pty_guarded ready.
        let attachedAck = try decodeHello([
            "sessionId": "fixture-session-id",
            "harness": "claude",
            "acceptsTypedChat": true,
            "chatMode": "pty_guarded",
            "attachState": "attached",
        ])
        store.receive(.hello(attachedAck), from: endpoint, generation: generation)
        let readyClaude = try #require(store.machines.first?.sessions.first { $0.sessionId == "fixture-session-id" })
        #expect(store.composerReadiness(machineID: machineID, session: readyClaude)
            == .ready(chatMode: .ptyGuarded, routeMode: .direct))
        #expect(store.nativeChatAvailable(machineID: machineID, session: readyClaude))

        // v0.9.6 read-only Codex row (acceptsTypedChat == false, chatMode omitted) stays readOnly
        // even when the connection advertises structured_chat capability.
        let threadID = UUID().uuidString.lowercased()
        let codexSocket = UUID()
        let readOnlyCodexAck = try decodeHello([
            "sessionId": "legacy-codex-id",
            "harness": "codex",
            "harnessSessionId": threadID,
            "acceptsTypedChat": false,
            "chatMode": NSNull(),
            "attachState": "attached",
            "capabilities": ["structured_chat"],
        ])
        store.receive(.hello(readOnlyCodexAck, authorityPublicKey: Data(repeating: 2, count: 32)),
                      from: endpoint, generation: generation)
        store.receive(.structuredChatAdmission(codexSocket), from: endpoint, generation: generation)
        store.receive(
            .structuredChatAttachment(
                sessionID: "legacy-codex-id",
                StructuredChatAttachment(readOnlyCodexAck),
                generation: codexSocket
            ),
            from: endpoint,
            generation: generation
        )
        let codexRow = try #require(store.machines.first?.sessions.first { $0.sessionId == "legacy-codex-id" })
        #expect(store.composerReadiness(machineID: machineID, session: codexRow)
            == .readOnly(chatMode: .readOnly, routeMode: .direct))
        #expect(!store.nativeChatAvailable(machineID: machineID, session: codexRow))

        // Pre-0.9.6 legacy Codex (acceptsTypedChat omitted, chatMode omitted) resolves to structured:
        // unavailable without structured_chat capability, and ready once signed Direct + structured_chat attaches.
        let omittedCodexRow = try decodeSession([
            "sessionId": "omitted-codex-id",
            "harness": "codex",
            "harnessSessionId": threadID,
            "acceptsTypedChat": NSNull(),
            "chatMode": NSNull(),
        ])
        store.receive(.sessions(SessionListResponse(
            type: "session_list_response",
            id: "list-legacy-codex-2",
            timestamp: "2026-12-21T00:00:00.000Z",
            sessions: [claudeRow, legacyCodexReadOnly, omittedCodexRow],
            requestId: "req-legacy-codex-2",
            daemonPorts: nil,
            machine: nil
        )), from: endpoint, generation: generation)
        let noCapAck = try decodeHello([
            "sessionId": "omitted-codex-id",
            "harness": "codex",
            "harnessSessionId": threadID,
            "acceptsTypedChat": NSNull(),
            "chatMode": NSNull(),
            "attachState": "attached",
            "capabilities": ["workspaces"],
        ])
        store.receive(.hello(noCapAck, authorityPublicKey: Data(repeating: 2, count: 32)),
                      from: endpoint, generation: generation)
        store.receive(
            .structuredChatAttachment(
                sessionID: "omitted-codex-id",
                StructuredChatAttachment(noCapAck),
                generation: codexSocket
            ),
            from: endpoint,
            generation: generation
        )
        let omittedNoCap = try #require(store.machines.first?.sessions.first { $0.sessionId == "omitted-codex-id" })
        #expect(store.composerReadiness(machineID: machineID, session: omittedNoCap)
            == .unavailable(chatMode: .structured, routeMode: .direct))
        #expect(!store.nativeChatAvailable(machineID: machineID, session: omittedNoCap))

        let capAck = try decodeHello([
            "sessionId": "omitted-codex-id",
            "harness": "codex",
            "harnessSessionId": threadID,
            "acceptsTypedChat": NSNull(),
            "chatMode": NSNull(),
            "attachState": "attached",
            "capabilities": ["structured_chat"],
        ])
        store.receive(.hello(capAck, authorityPublicKey: Data(repeating: 2, count: 32)),
                      from: endpoint, generation: generation)
        store.receive(
            .structuredChatAttachment(
                sessionID: "omitted-codex-id",
                StructuredChatAttachment(capAck),
                generation: codexSocket
            ),
            from: endpoint,
            generation: generation
        )
        let omittedReady = try #require(store.machines.first?.sessions.first { $0.sessionId == "omitted-codex-id" })
        #expect(store.composerReadiness(machineID: machineID, session: omittedReady)
            == .ready(chatMode: .structured, routeMode: .direct))
        #expect(store.nativeChatAvailable(machineID: machineID, session: omittedReady))
    }

    @MainActor @Test func retiredRelayRouteWithClearedGenerationIsNeverReportedReady() throws {
        let key = ClientIdentity().publicKeyRaw
        let machineIdentity = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let keyEncoded = RelayCrypto.b64(key)
        let pin = try RelayMachinePin(relayURL: "wss://relay.example.test", machinePublicKey: keyEncoded)
        let direct = MachineEndpoint(host: "127.0.0.1", port: 28040)
        let relay = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(
            profiles: [
                MachineRouteProfile(
                    machineID: machineIdentity,
                    routes: [relay],
                    displayName: "Dual Route",
                    machinePublicKey: keyEncoded,
                    navigationID: relay.id
                ),
                MachineRouteProfile(machineID: nil, routes: [direct], displayName: "Direct"),
            ],
            identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let directGen = try #require(store.connectionGenerations[direct])
        let relayGen = try #require(store.connectionGenerations[relay])

        let descriptor: [String: Any] = [
            "id": machineIdentity,
            "name": "Dual Route",
            "platform": "darwin",
            "remiVersion": "0.9.7",
            "harnesses": ["claude"],
            "capabilities": [],
        ]
        let hubAck = try decodeHello([
            "sessionId": NSNull(),
            "harness": NSNull(),
            "acceptsTypedChat": NSNull(),
            "chatMode": NSNull(),
            "machine": descriptor,
        ])

        // Relay connects first and lists a live Claude pty_guarded session pinned to the relay route.
        store.receive(.hello(hubAck, authorityPublicKey: key), from: relay, generation: relayGen)
        let claudeRow = try decodeSession([
            "sessionId": "retired-relay-session",
            "harness": "claude",
            "acceptsTypedChat": true,
            "chatMode": "pty_guarded",
        ])
        store.receive(.sessions(SessionListResponse(
            type: "session_list_response",
            id: "list-retire-1",
            timestamp: "2026-12-21T00:00:00.000Z",
            sessions: [claudeRow],
            requestId: "req-retire-1",
            daemonPorts: nil,
            machine: nil
        )), from: relay, generation: relayGen)
        let relayMachineID = try #require(store.machines.first { $0.routes.contains(relay) }?.id)
        let liveOverRelay = try #require(store.machine(withIdentifier: relayMachineID)?.sessions.first)
        let sessionKey = store.sessionKey(machineID: relayMachineID, sessionID: liveOverRelay.sessionId)
        #expect(store.ownedSessionRoutes[sessionKey] == relay)
        #expect(store.composerReadiness(machineID: relayMachineID, session: liveOverRelay)
            == .ready(chatMode: .ptyGuarded, routeMode: .relay))

        // Direct authenticates with the same machine identity, consolidates, and retires the Relay route.
        store.ownedObserveParentHello(direct, key: key)
        store.receive(.hello(hubAck, authorityPublicKey: key), from: direct, generation: directGen)
        #expect(store.machines.count == 1)
        #expect(store.connectionGenerations[relay] == nil)
        #expect(store.helloAcksByEndpoint[relay] == nil)
        let consolidated = try #require(store.machines.first)
        #expect(consolidated.id == relayMachineID)
        let afterRetire = try #require(consolidated.sessions.first)
        #expect(store.ownedSessionRoutes[store.sessionKey(machineID: consolidated.id, sessionID: afterRetire.sessionId)] == relay)
        #expect(store.composerReadiness(machineID: consolidated.id, session: afterRetire)
            == .unavailable(chatMode: .ptyGuarded, routeMode: .relay))
        #expect(!store.nativeChatAvailable(machineID: consolidated.id, session: afterRetire))
    }

    @MainActor @Test func relayChildHelloAckPropagatesCodexChatModeAndAcceptsTypedChatAfterOmittedCensus() throws {
        let pin = try RelayMachinePin(
            relayURL: "wss://relay.example.test",
            machinePublicKey: Data(repeating: 7, count: 32).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        )
        let endpoint = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(
            endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let machineID = try #require(store.machines.first?.id)
        let generation = try #require(store.connectionGenerations[endpoint])
        let socket = UUID()
        let sessionID = UUID().uuidString.lowercased()
        let threadID = UUID().uuidString.lowercased()

        // Relay hub hello admits the machine channel.
        let hubAck = try decodeHello([
            "sessionId": NSNull(),
            "harness": NSNull(),
            "acceptsTypedChat": NSNull(),
            "chatMode": NSNull(),
        ])
        store.receive(.hello(hubAck, authorityPublicKey: Data(repeating: 7, count: 32)),
                      from: endpoint, generation: generation)
        store.receive(.composerAdmission(socket: socket, hub: HubSupportAck(hubAck)), from: endpoint, generation: generation)
        store.receive(.structuredChatAdmission(socket), from: endpoint, generation: generation)

        // Partial session census lists a Codex session omitting chatMode and acceptsTypedChat.
        let omittedRow = try decodeSession([
            "sessionId": sessionID,
            "harness": "codex",
            "canAttach": true,
            "acceptsTypedChat": NSNull(),
            "chatMode": NSNull(),
        ])
        let list = SessionListResponse(
            type: "session_list_response",
            id: "list-relay-1",
            timestamp: "2026-12-21T00:00:00.000Z",
            sessions: [omittedRow],
            requestId: "req-relay-1",
            daemonPorts: nil,
            machine: nil
        )
        store.receive(.sessions(list), from: endpoint, generation: generation)
        let before = try #require(store.machines.first?.sessions.first)
        #expect(before.chatMode == nil)
        #expect(before.acceptsTypedChat == nil)

        // Production Codex Relay child hello_ack JSON frame flows through RemiConnection's wire
        // decoder/validator -> StructuredChatAttachment -> .structuredChatAttachment -> MachineStore.
        let childJSON = try JSONSerialization.data(withJSONObject: [
            "type": "hello_ack",
            "id": UUID().uuidString.lowercased(),
            "timestamp": "2026-12-21T00:00:01.000Z",
            "serverVersion": "1.0.0",
            "protocolVersion": 1,
            "sessionId": sessionID,
            "isResume": false,
            "replayCount": 0,
            "nextBulletId": 1,
            "daemonVersion": "0.9.7",
            "harness": "codex",
            "harnessSessionId": threadID,
            "acceptsTypedChat": true,
            "chatMode": "structured",
            "attachState": "attached",
            "capabilities": ["structured_chat"],
        ])
        let childEvent = try #require(try RemiConnection.relayChildStructuredAttachmentEvent(
            from: childJSON,
            parentSessionID: hubAck.sessionId,
            requestedChildren: [sessionID],
            generation: socket
        ))
        store.receive(childEvent, from: endpoint, generation: generation)
        // The connection reports the same Hello for the composer too. Before that the store does not
        // know how the session is reached, also behind this older hub (ADR 0053).
        let listed = try #require(store.machines.first?.sessions.first)
        #expect(listed.chatMode == .structured && listed.acceptsTypedChat == true)
        #expect(!store.nativeChatAvailable(machineID: machineID, session: listed))
        store.receive(.composerAttachment(
            sessionID: sessionID,
            ComposerAttachment(try JSONDecoder().decode(HelloAckMessage.self, from: childJSON)),
            socket: socket
        ), from: endpoint, generation: generation)
        let after = try #require(store.machines.first?.sessions.first)
        #expect(after.chatMode == .structured)
        #expect(after.acceptsTypedChat == true)
        #expect(store.composerReadiness(machineID: machineID, session: after)
            == .ready(chatMode: .structured, routeMode: .relay))
        #expect(store.nativeChatAvailable(machineID: machineID, session: after))

        // A refreshed Relay child hello_ack JSON frame switching to read_only updates the row cleanly.
        let readOnlyJSON = try JSONSerialization.data(withJSONObject: [
            "type": "hello_ack",
            "id": UUID().uuidString.lowercased(),
            "timestamp": "2026-12-21T00:00:02.000Z",
            "serverVersion": "1.0.0",
            "protocolVersion": 1,
            "sessionId": sessionID,
            "isResume": false,
            "replayCount": 0,
            "nextBulletId": 1,
            "daemonVersion": "0.9.7",
            "harness": "codex",
            "harnessSessionId": threadID,
            "acceptsTypedChat": false,
            "chatMode": "read_only",
            "attachState": "attached",
            "capabilities": [],
        ])
        let readOnlyEvent = try #require(try RemiConnection.relayChildStructuredAttachmentEvent(
            from: readOnlyJSON,
            parentSessionID: hubAck.sessionId,
            requestedChildren: [sessionID],
            generation: socket
        ))
        store.receive(readOnlyEvent, from: endpoint, generation: generation)
        let updated = try #require(store.machines.first?.sessions.first)
        #expect(updated.chatMode == .readOnly)
        #expect(updated.acceptsTypedChat == false)
        #expect(store.composerReadiness(machineID: machineID, session: updated)
            == .readOnly(chatMode: .readOnly, routeMode: .relay))
        #expect(!store.nativeChatAvailable(machineID: machineID, session: updated))
    }

    @MainActor @Test func storePropagatesChatModeFromHelloAckAndPreservesAcrossPartialLists() throws {
        let endpoint = MachineEndpoint(host: "192.0.2.25", port: 28025)
        let store = MachineStore(
            endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let machineID = try #require(store.machines.first?.id)
        let generation = try #require(store.connectionGenerations[endpoint])

        // Initial list entry carries explicit pty_guarded.
        let initialRow = try decodeSession([
            "sessionId": "fixture-session-id",
            "harness": "claude",
            "acceptsTypedChat": true,
            "chatMode": "pty_guarded",
        ])
        let initialList = SessionListResponse(
            type: "session_list_response",
            id: "list-1",
            timestamp: "2026-12-21T00:00:00.000Z",
            sessions: [initialRow],
            requestId: "req-1",
            daemonPorts: nil,
            machine: nil
        )
        store.receive(.sessions(initialList), from: endpoint, generation: generation)
        let first = try #require(store.machines.first?.sessions.first)
        #expect(first.chatMode == .ptyGuarded)

        // Partial list omitting chatMode preserves previously known chatMode.
        let partialRow = try decodeSession([
            "sessionId": "fixture-session-id",
            "harness": "claude",
            "acceptsTypedChat": NSNull(),
            "chatMode": NSNull(),
        ])
        let partialList = SessionListResponse(
            type: "session_list_response",
            id: "list-2",
            timestamp: "2026-12-21T00:00:01.000Z",
            sessions: [partialRow],
            requestId: "req-2",
            daemonPorts: nil,
            machine: nil
        )
        store.receive(.sessions(partialList), from: endpoint, generation: generation)
        let preserved = try #require(store.machines.first?.sessions.first)
        #expect(preserved.chatMode == .ptyGuarded)

        // Admitted hello_ack with chatMode read_only overrides the row before any list response.
        let ack = try decodeHello([
            "sessionId": "fixture-session-id",
            "harness": "agy",
            "acceptsTypedChat": false,
            "chatMode": "read_only",
        ])
        store.ownedObserveParentHello(endpoint, key: nil)
        store.receive(.hello(ack), from: endpoint, generation: generation)
        let updated = try #require(store.machines.first?.sessions.first)
        #expect(updated.chatMode == .readOnly)
        #expect(store.composerReadiness(machineID: machineID, session: updated)
            == .readOnly(chatMode: .readOnly, routeMode: .direct))
        #expect(!store.nativeChatAvailable(machineID: machineID, session: updated))
    }

    @MainActor @Test func sendChatRefusesReadOnlyCodexRowEvenWithReadyStructuredAttachment() async throws {
        let direct = MachineEndpoint(host: "192.0.2.28", port: 28028)
        let pin = try RelayMachinePin(
            relayURL: "wss://relay.example.test",
            machinePublicKey: Data(repeating: 5, count: 32).base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        )
        let relay = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(
            endpoints: [direct, relay], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }

        let threadID = UUID().uuidString.lowercased()
        let directKey = Data(repeating: 3, count: 32)
        let relayKey = Data(repeating: 5, count: 32)

        for (endpoint, expectedRoute, authorityKey) in [
            (direct, ComposerRouteMode.direct, directKey),
            (relay, ComposerRouteMode.relay, relayKey),
        ] {
            let machine = try #require(store.machines.first { $0.endpoint == endpoint })
            let generation = try #require(store.connectionGenerations[endpoint])
            let socket = UUID()
            let explicitID = UUID().uuidString.lowercased()
            let legacyID = UUID().uuidString.lowercased()

            let hubAck = try decodeHello([
                "sessionId": NSNull(),
                "harness": NSNull(),
                "acceptsTypedChat": NSNull(),
                "chatMode": NSNull(),
            ])
            if expectedRoute == .direct {
                store.ownedObserveParentHello(endpoint, key: authorityKey)
            }
            store.receive(.hello(hubAck, authorityPublicKey: authorityKey), from: endpoint, generation: generation)
            store.receive(.structuredChatAdmission(socket), from: endpoint, generation: generation)

            // Both an explicit `chatMode: "read_only"` Codex row (even with acceptsTypedChat: true)
            // and a legacy `acceptsTypedChat: false` Codex row (with chatMode omitted) must be refused.
            let explicitReadOnly = try decodeSession([
                "sessionId": explicitID,
                "harness": "codex",
                "harnessSessionId": threadID,
                "canAttach": true,
                "acceptsTypedChat": true,
                "chatMode": "read_only",
                "wsPort": endpoint.port,
            ])
            let legacyReadOnly = try decodeSession([
                "sessionId": legacyID,
                "harness": "codex",
                "harnessSessionId": threadID,
                "canAttach": true,
                "acceptsTypedChat": false,
                "chatMode": NSNull(),
                "wsPort": endpoint.port,
            ])
            let list = SessionListResponse(
                type: "session_list_response",
                id: "list-send-ro-\(expectedRoute.rawValue)",
                timestamp: "2026-12-21T00:00:00.000Z",
                sessions: [explicitReadOnly, legacyReadOnly],
                requestId: "req-send-ro-\(expectedRoute.rawValue)",
                daemonPorts: nil,
                machine: nil
            )
            store.receive(.sessions(list), from: endpoint, generation: generation)

            // Attach ready structured_chat capabilities + bound thread for both sessions so only
            // the resolved `read_only` chatMode stands between sendChat and structured submission.
            for (sid, ackAcceptsTypedChat) in [(explicitID, true), (legacyID, false)] {
                let readyAck = try decodeHello([
                    "sessionId": sid,
                    "harness": "codex",
                    "harnessSessionId": threadID,
                    "acceptsTypedChat": ackAcceptsTypedChat,
                    "chatMode": NSNull(),
                    "attachState": "attached",
                    "capabilities": ["structured_chat"],
                ])
                if expectedRoute == .direct {
                    // On a direct socket the session's own Hello says that it is the older kind.
                    store.receive(.hello(readyAck, authorityPublicKey: authorityKey), from: endpoint, generation: generation)
                }
                store.receive(
                    .structuredChatAttachment(
                        sessionID: sid,
                        StructuredChatAttachment(readyAck),
                        generation: socket
                    ),
                    from: endpoint,
                    generation: generation
                )
                let row = try #require(
                    store.machine(withIdentifier: machine.id)?.sessions.first { $0.sessionId == sid }
                )
                #expect(store.composerReadiness(machineID: machine.id, session: row)
                    == .readOnly(chatMode: .readOnly, routeMode: expectedRoute))
                #expect(!store.nativeChatAvailable(machineID: machine.id, session: row))

                let sent = await store.sendChat(
                    machineID: machine.id,
                    sessionId: sid,
                    content: "must not route to structured send"
                )
                #expect(!sent)
                #expect(store.outgoingMessages(machineID: machine.id, sessionID: sid).isEmpty)
                #expect(store.outgoingHistory.isEmpty)
                #expect(store.latestOperationError?.contains("cannot accept chat") == true)
            }
        }
    }

    @Test func codexReadOnlyNoticeNeverClaimsWebOnlyAvailability() {
        #expect(!RemiReadOnlyChat.notice(harness: "codex").contains("Remi Web"))
        #expect(!RemiReadOnlyChat.notice(harness: "codex", terminalAvailable: true).contains("Remi Web"))
    }
}
