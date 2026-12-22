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

    @Test func decodesAllFourChatModesOnHelloAckAndSession() throws {
        let pairs: [(String, SessionChatMode)] = [
            ("pty_guarded", .ptyGuarded),
            ("structured", .structured),
            ("acp_prompt", .acpPrompt),
            ("read_only", .readOnly),
        ]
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
        let ack = try decodeHello([
            "harness": "agy",
            "acceptsTypedChat": true,
            "chatMode": "future_chat_mode_v9",
        ])
        #expect(ack.chatMode == nil)
        #expect(ack.effectiveChatMode == .acpPrompt)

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
        #expect(SessionChatMode.legacy(harness: "agy", acceptsTypedChat: true) == .acpPrompt)
        #expect(SessionChatMode.legacy(harness: "opencode", acceptsTypedChat: true) == .ptyGuarded)
        #expect(SessionChatMode.legacy(harness: "opencode", acceptsTypedChat: false) == .readOnly)
        #expect(SessionChatMode.legacy(harness: "opencode", acceptsTypedChat: nil) == .readOnly)
    }

    @Test func unifiedProjectionHandlesAllFourModesAcrossDirectAndRelay() {
        // pty_guarded
        #expect(UnifiedComposerReadiness.project(
            chatMode: .ptyGuarded, routeMode: .direct, isLiveSession: true,
            acceptsTypedChat: true, signedDirectAttached: false, structuredState: nil
        ) == .ready(chatMode: .ptyGuarded, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .ptyGuarded, routeMode: .relay, isLiveSession: false,
            acceptsTypedChat: true, signedDirectAttached: false, structuredState: nil
        ) == .readOnly(chatMode: .ptyGuarded, routeMode: .relay))

        // structured
        #expect(UnifiedComposerReadiness.project(
            chatMode: .structured, routeMode: .relay, isLiveSession: true,
            acceptsTypedChat: true, signedDirectAttached: false, structuredState: .waitingForThread
        ) == .waitingForThread(chatMode: .structured, routeMode: .relay))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .structured, routeMode: .direct, isLiveSession: true,
            acceptsTypedChat: true, signedDirectAttached: true, structuredState: .ready
        ) == .ready(chatMode: .structured, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .structured, routeMode: .direct, isLiveSession: true,
            acceptsTypedChat: true, signedDirectAttached: true, structuredState: .needsReconnect
        ) == .needsReconnect(chatMode: .structured, routeMode: .direct))

        // acp_prompt: Direct signed only; Relay and closed Direct stay unavailable
        #expect(UnifiedComposerReadiness.project(
            chatMode: .acpPrompt, routeMode: .direct, isLiveSession: true,
            acceptsTypedChat: true, signedDirectAttached: true, structuredState: nil
        ) == .ready(chatMode: .acpPrompt, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .acpPrompt, routeMode: .direct, isLiveSession: true,
            acceptsTypedChat: true, signedDirectAttached: false, structuredState: nil
        ) == .unavailable(chatMode: .acpPrompt, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .acpPrompt, routeMode: .direct, isLiveSession: true,
            acceptsTypedChat: false, signedDirectAttached: true, structuredState: nil
        ) == .unavailable(chatMode: .acpPrompt, routeMode: .direct))
        #expect(UnifiedComposerReadiness.project(
            chatMode: .acpPrompt, routeMode: .relay, isLiveSession: true,
            acceptsTypedChat: false, signedDirectAttached: true, structuredState: nil
        ) == .unavailable(chatMode: .acpPrompt, routeMode: .relay))

        // read_only
        #expect(UnifiedComposerReadiness.project(
            chatMode: .readOnly, routeMode: .direct, isLiveSession: true,
            acceptsTypedChat: false, signedDirectAttached: true, structuredState: nil
        ) == .readOnly(chatMode: .readOnly, routeMode: .direct))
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

        // Initial list entry carries explicit acp_prompt.
        let initialRow = try decodeSession([
            "sessionId": "fixture-session-id",
            "harness": "agy",
            "acceptsTypedChat": false,
            "chatMode": "acp_prompt",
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
        #expect(first.chatMode == .acpPrompt)
        #expect(store.composerReadiness(machineID: machineID, session: first)
            == .unavailable(chatMode: .acpPrompt, routeMode: .direct))
        #expect(!store.nativeChatAvailable(machineID: machineID, session: first))

        // Partial list omitting chatMode preserves previously known chatMode.
        let partialRow = try decodeSession([
            "sessionId": "fixture-session-id",
            "harness": "agy",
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
        #expect(preserved.chatMode == .acpPrompt)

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
    }

    @Test func codexReadOnlyNoticeNeverClaimsWebOnlyAvailability() {
        #expect(!RemiReadOnlyChat.notice(harness: "codex").contains("Remi Web"))
        #expect(!RemiReadOnlyChat.notice(harness: "codex", terminalAvailable: true).contains("Remi Web"))
    }
}
