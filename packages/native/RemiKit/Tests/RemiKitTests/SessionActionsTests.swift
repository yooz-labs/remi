import Foundation
import Testing
@testable import RemiKit

@Suite struct SessionActionsProtocolTests {
    @Test func handoffGoldenAndStrictBounds() throws {
        let data = try FixtureConformanceTests.edited("handoff_brief_result", [:])
        let result = try SessionActionResult.decode(data)
        #expect(result.kind == .brief)
        #expect(result.text == "Directory: /fixture")
        #expect(result.omissions == [.branch])
        let boundary = String(repeating: "é", count: 8192)
        let largest = try SessionActionResult.decode(
            FixtureConformanceTests.edited("handoff_brief_result", ["brief": boundary])
        )
        #expect(largest.text == boundary)
        for code in ["not_attached", "unavailable", "busy", "stale_binding", "unknown"] {
            let refusal = try FixtureConformanceTests.edited("handoff_brief_result", [
                "outcome": "refused", "code": code, "brief": nil, "omitted": nil,
            ])
            if code == "unknown" {
                #expect(throws: WireFrameError.self) { try SessionActionResult.decode(refusal) }
            } else {
                #expect(try SessionActionResult.decode(refusal).code == code)
            }
        }
        let bad = [
            try FixtureConformanceTests.edited("handoff_brief_result", ["brief": String(repeating: "é", count: 8193)]),
            try FixtureConformanceTests.edited("handoff_brief_result", ["omitted": ["branch", "branch"]]),
            try FixtureConformanceTests.edited("handoff_brief_result", ["omitted": ["unknown"]]),
            try FixtureConformanceTests.edited("handoff_brief_result", ["code": "busy"]),
            Data("{\"type\":\"handoff_brief_result\",\"type\":\"handoff_brief_result\"}".utf8),
        ]
        for frame in bad {
            #expect(throws: WireFrameError.self) { try SessionActionResult.decode(frame) }
        }
    }

    @Test func invalidContextLeavesSessionControls() throws {
        let data = try FixtureConformanceTests.edited("hello_ack_profile", [
            "contextUsage": ["usedTokens": 100, "windowTokens": 0, "observedAt": 2],
            "controls": ["model": ["id": "fixture"]],
        ])
        let ack = try JSONDecoder().decode(HelloAckMessage.self, from: data)
        #expect(ack.contextUsage == nil)
        #expect(ack.controls?.model.id == "fixture")
    }
    @Test func contextBoundariesAndStrictWireMembers() throws {
        let valid: [String: Int64] = ["usedTokens": 0, "windowTokens": 1, "observedAt": 9_007_199_254_740_991]
        let decoder = JSONDecoder()
        let data = try JSONSerialization.data(withJSONObject: valid)
        #expect(try decoder.decode(SessionContextUsage.self, from: data).observedAt == valid["observedAt"])
        let invalidReports: [(String, Any)] = [
            ("usedTokens", -1), ("usedTokens", 9_007_199_254_740_992 as Int64),
            ("usedTokens", 1.5), ("usedTokens", true),
            ("windowTokens", 0), ("observedAt", 0), ("extra", 1),
        ]
        for (member, invalid) in invalidReports {
            var report: [String: Any] = valid
            report[member] = invalid
            let bad = try JSONSerialization.data(withJSONObject: report)
            #expect(throws: (any Error).self) { try decoder.decode(SessionContextUsage.self, from: bad) }
        }
        let hello = try FixtureConformanceTests.edited("hello_ack_profile", ["contextUsage": valid])
        let text = String(decoding: hello, as: UTF8.self)
        #expect(try decoder.decode(HelloAckMessage.self, from: SessionContextUsage.checkedFrame(hello)).contextUsage != nil)
        for (from, to) in [
            (#""usedTokens""#, #""usedTokens":42,"usedTokens""#),
            (#""contextUsage""#, #""contextUsage":null,"contextUsage""#),
        ] {
            let duplicate = Data(text.replacingOccurrences(of: from, with: to).utf8)
            let ack = try decoder.decode(HelloAckMessage.self, from: SessionContextUsage.checkedFrame(duplicate))
            #expect(ack.contextUsage == nil)
            #expect(ack.sessionId != nil)
        }
    }

}

@MainActor @Suite struct SessionActionsStoreTests {
    @Test func attachmentCorrelatesAndDismissesBothSheets() throws {
        let endpoint = MachineEndpoint(host: "192.0.2.52", port: 28440)
        let key = Data(repeating: 12, count: 32)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(),
                                 clientVersion: "test", clientId: "session-actions-test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let generation = try #require(store.connectionGenerations[endpoint])
        let socket = UUID()
        let sessionID = "fixture-session-id"
        let decoder = JSONDecoder()
        store.ownedObserveParentHello(endpoint, key: key)
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "sessionId": sessionID, "attachState": "attached",
            "harness": "codex", "harnessSessionId": "fixture-codex-thread",
            "capabilities": ["session_compaction", "handoff_brief"],
            "machine": [
                "id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": "Studio",
                "platform": "darwin", "remiVersion": "0.9.9", "harnesses": ["codex"], "capabilities": [],
            ],
        ])
        let hello = try decoder.decode(HelloAckMessage.self, from: helloData)
        store.receive(.hello(hello, authorityPublicKey: key), from: endpoint, generation: generation)
        store.receive(.composerAdmission(socket: socket, hub: nil), from: endpoint, generation: generation)
        let machineID = store.machines[0].id
        store.machines[0].sessions = [DiscoverableSession(
            sessionId: sessionID, name: "Fixture", projectPath: "/fixture", status: "idle",
            lastActivity: nil, source: "daemon", lastMessage: nil, harness: "codex", canAttach: true,
            wsPort: endpoint.port, claudeSessionId: nil, transcriptPath: nil, canResume: false,
            machineId: machineID, harnessSessionId: "fixture-codex-thread"
        )]
        let legacy = try decoder.decode(HelloAckMessage.self, from: FixtureConformanceTests.fixture("hello_ack_legacy"))
        store.receive(.composerAttachment(sessionID: sessionID, ComposerAttachment(legacy), socket: socket),
                      from: endpoint, generation: generation)
        #expect(!store.sessionActions(machineID: machineID, sessionID: sessionID).compact)
        for (capability, compact) in [("session_compaction", true), ("handoff_brief", false)] {
            var single = try #require(JSONSerialization.jsonObject(with: helloData) as? [String: Any])
            single["capabilities"] = [capability]
            let ack = try decoder.decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: single))
            store.receive(.composerAttachment(sessionID: sessionID, ComposerAttachment(ack), socket: socket),
                          from: endpoint, generation: generation)
            let actions = store.sessionActions(machineID: machineID, sessionID: sessionID)
            #expect(actions.compact == compact)
            #expect(actions.brief != compact)
        }
        store.receive(.composerAttachment(sessionID: sessionID, ComposerAttachment(hello), socket: socket),
                      from: endpoint, generation: generation)
        #expect(store.sessionActions(machineID: machineID, sessionID: sessionID).brief)

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let suite = "remi.session-actions.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("fixture baseline", forKey: "test")
        store.restoreDismissedUsageNotices(from: defaults)
        store.restoreProfileStatus(from: ProfileStatusCache(directory: directory.appendingPathComponent("profiles")))
        store.configureChatMediaCache(ChatMediaDiskCache(directory: directory.appendingPathComponent("media")))
        let sentinels = ["NATIVE_BRIEF_SENTINEL", "NATIVE_SUMMARY_SENTINEL"]
        func persisted() throws -> [String: Data] {
            var files = ["defaults": try PropertyListSerialization.data(
                fromPropertyList: defaults.persistentDomain(forName: suite) ?? [:], format: .binary, options: 0
            )]
            for path in try FileManager.default.subpathsOfDirectory(atPath: directory.path) {
                let url = directory.appendingPathComponent(path)
                if let data = try? Data(contentsOf: url) { files[path] = data }
            }
            for (path, bytes) in files {
                for sentinel in sentinels {
                    #expect(!path.contains(sentinel))
                    #expect(bytes.range(of: Data(sentinel.utf8)) == nil)
                    #expect(bytes.range(of: try #require(sentinel.data(using: .utf16BigEndian))) == nil)
                }
            }
            return files
        }
        let before = try persisted()
        for kind in [SessionActionKind.compact, .brief] {
            store.startSessionAction(kind, machineID: machineID, sessionID: sessionID)
            store.startSessionAction(kind, machineID: machineID, sessionID: sessionID)
            #expect(store.sessionActionPending.count == 1)
            let request = try #require(store.sessionActionPending.values.first)
            let sentinel = kind == .brief ? "NATIVE_BRIEF_SENTINEL" : "NATIVE_SUMMARY_SENTINEL"
            let fixture = kind == .brief ? "handoff_brief_result" : "compact_result"
            let field = kind == .brief ? "brief" : "summary"
            let receive = { (session: String, socket: UUID) in
                let result = try SessionActionResult.decode(FixtureConformanceTests.edited(fixture, [
                    "requestId": request.id, "sessionId": session, field: sentinel,
                ]))
                store.receiveSessionAction(result, endpoint: endpoint, socket: socket)
            }
            try receive("another-session", socket)
            try receive(sessionID, UUID())
            #expect(store.sessionActionPending.count == 1)
            #expect(store.sessionActions(machineID: machineID, sessionID: sessionID).sheet?.text == nil)
            try receive(sessionID, socket)
            #expect(store.sessionActions(machineID: machineID, sessionID: sessionID).sheet?.text == sentinel)
            #expect(try persisted() == before)
            store.dismissSessionActions(machineID: machineID, sessionID: sessionID)
            try receive(sessionID, socket)
            #expect(store.sessionActionSheets.isEmpty)
            #expect(store.sessionActionPresentations.isEmpty)
            #expect(try persisted() == before)
        }
        let sessionKey = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        store.routeBySession[sessionKey] = endpoint
        let report = try decoder.decode(SessionContextUsage.self, from: Data(
            #"{"usedTokens":20,"windowTokens":100,"observedAt":1000}"#.utf8
        ))
        func noteUsage() {
            store.receive(.sessionContextUsage(sessionID: sessionID, usage: report),
                          from: endpoint, generation: generation)
            #expect(store.sessionContextReports[sessionKey] == report)
        }
        noteUsage()
        store.startSessionAction(.brief, machineID: machineID, sessionID: sessionID)
        let rotation = try decoder.decode(SessionRotatedMessage.self,
            from: FixtureConformanceTests.fixture("session_rotated"))
        store.receive(.sessionRotated(rotation), from: endpoint, generation: generation)
        #expect(store.sessionContextReports[sessionKey] == nil)
        #expect(store.sessionActionPending.isEmpty)
        #expect(store.sessionActions(machineID: machineID, sessionID: sessionID).sheet == nil)
        noteUsage()
        store.receive(.composerAttachment(sessionID: sessionID, nil, socket: socket),
                      from: endpoint, generation: generation)
        #expect(store.sessionContextReports[sessionKey] == nil)
        noteUsage()
        store.loseComposerTransport(endpoint)
        #expect(store.sessionContextReports[sessionKey] == nil)
        if let output = ProcessInfo.processInfo.environment["REMI_SESSION_ACTIONS_ARTIFACTS"] {
            let receipt = "Isolated store defaults and cache roots\nbefore: \(before.keys.sorted())\nafter: \(try persisted().keys.sorted())\nBoth sentinel results removed on dismissal; late results ignored.\n"
            try receipt.write(to: URL(fileURLWithPath: output).appendingPathComponent("container.txt"),
                              atomically: true, encoding: .utf8)
        }
    }

    @Test(arguments: ["session_killed", "session_update", "retired_child", "SESSION_ENDED", "AUTH_REQUIRED", "failClosed"])
    func teardownClearsSessionActionState(_ event: String) throws {
        let fixture = try admittedActionStore()
        let (store, endpoint, generation, socket, key) = fixture
        defer { store.stop() }
        let other = MachineSessionKey(machineID: key.machineID, sessionID: "other-session")
        let report = try JSONDecoder().decode(SessionContextUsage.self, from: Data(
            #"{"usedTokens":20,"windowTokens":100,"observedAt":1000}"#.utf8
        ))
        let controls = SessionControls(model: .init(id: "fixture"))
        for session in [key, other] {
            store.sessionContextReports[session] = report
            store.sessionControlsBySession[session] = controls
            store.firstSessionHelloControlsBySession[session] = controls
        }
        store.startSessionAction(.brief, machineID: key.machineID, sessionID: key.sessionID)
        let request = try #require(store.sessionActionPending.values.first)
        #expect(store.sessionActionSheets[key] != nil)
        store.sessionActionNotices[key] = "Fixture notice"
        switch event {
        case "session_killed":
            store.sessionByKillRequest["kill"] = key
            let response = try JSONDecoder().decode(KillSessionResponseMessage.self,
                from: FixtureConformanceTests.edited("kill_session_response", ["requestId": "kill", "success": true]))
            store.receive(.killSessionResponse(response), from: endpoint, generation: generation)
        case "session_update":
            let update = try JSONDecoder().decode(SessionUpdateMessage.self,
                from: FixtureConformanceTests.edited("session_update", ["session": [
                    "id": key.sessionID, "name": "Fixture", "startedAt": "2026-07-29T11:27:08Z",
                    "status": "idle", "isActive": false, "endedAt": "2026-07-29T11:27:09Z",
                ]]))
            store.receive(.sessionUpdate(update), from: endpoint, generation: generation)
        case "retired_child":
            store.routeBySession[key] = endpoint.sessionChild(port: 28441)
            let response = try JSONDecoder().decode(SessionListResponse.self,
                from: FixtureConformanceTests.edited("session_list_response", ["daemonPorts": [], "sessions": []]))
            store.receive(.sessions(response), from: endpoint, generation: generation)
            #expect(store.routeBySession[key] == nil)
        case "failClosed":
            store.failClosed(endpoint, machineIndex: 0, reason: "Fixture rejection")
        default:
            let error = try JSONDecoder().decode(ErrorMessage.self,
                from: FixtureConformanceTests.edited("error", ["code": event, "details": ["requestId": request.id]]))
            store.receive(.error(error, boardOrigin: socket), from: endpoint, generation: generation)
        }
        #expect(store.sessionActionPending.isEmpty)
        #expect(request.timeout.isCancelled)
        #expect(store.sessionActionPresentations[key] == nil)
        #expect(store.sessionActionSheets[key] == nil)
        #expect(store.sessionActionNotices[key] == nil)
        #expect(store.sessionContextReports[key] == nil)
        #expect(store.sessionControlsBySession[key] == nil)
        #expect(store.firstSessionHelloControlsBySession[key] == nil)
        let machineEnded = event == "AUTH_REQUIRED" || event == "failClosed"
        #expect(store.sessionContextReports[other] == (machineEnded ? nil : report))
        let late = try SessionActionResult.decode(FixtureConformanceTests.edited("handoff_brief_result",
            ["requestId": request.id, "sessionId": key.sessionID]))
        store.receive(.sessionActionResult(late, socket: socket), from: endpoint, generation: generation)
        #expect(store.sessionActionSheets[key] == nil)
    }

    @Test(arguments: [SessionActionKind.compact, .brief])
    func requestErrorSettlesOnlyTheCurrentAction(_ kind: SessionActionKind) throws {
        let (store, endpoint, generation, socket, key) = try admittedActionStore()
        defer { store.stop() }
        store.startSessionAction(kind, machineID: key.machineID, sessionID: key.sessionID)
        let pending = try #require(store.sessionActionPending.values.first)
        func receive(_ details: [String: String], _ origin: UUID, _ connection: UUID) throws {
            let error = try JSONDecoder().decode(ErrorMessage.self,
                from: FixtureConformanceTests.edited("error", ["code": "REQUEST_REFUSED", "details": details]))
            store.receive(.error(error, boardOrigin: origin), from: endpoint, generation: connection)
        }
        try receive(["requestId": pending.id], UUID(), generation)
        try receive(["requestId": pending.id], socket, UUID())
        try receive(["requestId": "unrelated"], socket, generation)
        try receive(["requestId": pending.id, "sessionId": "unrelated"], socket, generation)
        #expect(store.sessionActionPending[pending.id] != nil)
        #expect(store.latestError?.code == "REQUEST_REFUSED")
        store.latestError = nil
        try receive(["requestId": pending.id], socket, generation)
        #expect(store.sessionActionPending.isEmpty)
        #expect(pending.timeout.isCancelled)
        #expect(store.latestError == nil)
        let actions = store.sessionActions(machineID: key.machineID, sessionID: key.sessionID)
        if kind == .compact {
            #expect(!actions.compacting)
            #expect(actions.notice == "The session could not compact.")
        } else {
            #expect(actions.sheet?.status == "The handoff brief is unavailable.")
        }
    }

    private func admittedActionStore() throws -> (MachineStore, MachineEndpoint, UUID, UUID, MachineSessionKey) {
        let endpoint = MachineEndpoint(host: "192.0.2.52", port: 28440)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(),
                                 clientVersion: "test", clientId: "session-actions-test")
        store.ownedSuppressConnectionStart = true
        let sessionID = "fixture-session-id"
        let hello = try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.edited("hello_ack_profile", [
            "sessionId": sessionID, "attachState": "attached", "harness": "codex",
            "harnessSessionId": "thread", "capabilities": ["session_compaction", "handoff_brief"],
        ]))
        store.start()
        let generation = try #require(store.connectionGenerations[endpoint])
        let socket = UUID()
        let key = Data(repeating: 12, count: 32)
        store.ownedObserveParentHello(endpoint, key: key)
        store.receive(.hello(hello, authorityPublicKey: key), from: endpoint, generation: generation)
        let machineID = try #require(store.machines.first?.id)
        let session = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        store.machines[0].sessions = [DiscoverableSession(
            sessionId: sessionID, name: "Fixture", projectPath: "/fixture", status: "idle",
            lastActivity: nil, source: "daemon", lastMessage: nil, harness: "codex", canAttach: true,
            wsPort: endpoint.port, claudeSessionId: nil, transcriptPath: nil, canResume: false,
            machineId: machineID, harnessSessionId: "thread"
        )]
        store.routeBySession[session] = endpoint
        store.receive(.composerAdmission(socket: socket, hub: nil), from: endpoint, generation: generation)
        store.receive(.composerAttachment(sessionID: sessionID, ComposerAttachment(hello), socket: socket),
                      from: endpoint, generation: generation)
        return (store, endpoint, generation, socket, session)
    }

    @Test func relayNeedsHubCapabilityAsWellAsAttachedChildCapability() throws {
        let key = Data(repeating: 12, count: 32)
        let pin = try RelayMachinePin(relayURL: "wss://relay.example.test", machinePublicKey: RelayCrypto.b64(key))
        let endpoint = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(),
                                 clientVersion: "test", clientId: "session-actions-relay-test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let generation = try #require(store.connectionGenerations[endpoint])
        let socket = UUID()
        let sessionID = "fixture-session-id"
        let decoder = JSONDecoder()
        let child = try decoder.decode(HelloAckMessage.self, from: FixtureConformanceTests.edited("hello_ack_profile", [
            "sessionId": sessionID, "attachState": "attached", "harness": "codex",
            "harnessSessionId": "thread", "capabilities": ["session_compaction", "handoff_brief"],
        ]))
        for supported in [false, true] {
            let hub = try decoder.decode(HelloAckMessage.self, from: FixtureConformanceTests.edited("hello_ack_profile", [
                "sessionId": nil, "capabilities": supported ? ["session_actions_relay"] : [],
            ]))
            store.receive(.hello(hub, authorityPublicKey: key), from: endpoint, generation: generation)
            let machineID = try #require(store.machines.first?.id)
            store.machines[0].sessions = [DiscoverableSession(
                sessionId: sessionID, name: "Fixture", projectPath: "/fixture", status: "idle",
                lastActivity: nil, source: "daemon", lastMessage: nil, harness: "codex", canAttach: true,
                wsPort: nil, claudeSessionId: nil, transcriptPath: nil, canResume: false,
                machineId: machineID, harnessSessionId: "thread"
            )]
            store.routeBySession[MachineSessionKey(machineID: machineID, sessionID: sessionID)] = endpoint
            store.receive(.composerAdmission(socket: socket, hub: HubSupportAck(hub)), from: endpoint, generation: generation)
            store.receive(.composerAttachment(sessionID: sessionID, ComposerAttachment(child), socket: socket),
                          from: endpoint, generation: generation)
            let actions = store.sessionActions(machineID: machineID, sessionID: sessionID)
            #expect(actions.compact == supported)
            #expect(actions.brief == supported)
        }
    }

    @Test func compactionOutcomeAndUnknownCode() throws {
        let codes = ["not_attached", "unavailable", "already_running", "turn_running", "prompt_up",
                     "limit_wait", "stale_binding", "input_not_delivered", "rejected", "future_code"]
        let notices = try codes.map { code in
            MachineStore.compactionNotice(try SessionActionResult.decode(
                FixtureConformanceTests.edited("compact_result", [
                    "code": code, "outcome": "refused", "summary": nil,
                ])
            ))
        }
        #expect(Set(notices).count == codes.count)
        #expect(notices.last == "The session could not compact.")
        #expect(MachineStore.compactionNotice(nil) == "Compaction could not be confirmed.")
    }
}

#if os(macOS)
import AppKit
import RemiUI
import SwiftUI

@MainActor @Suite struct SessionActionsRenderTests {
    @Test func menuAndContextLabelRenderOffscreen() async throws {
        let report = try JSONDecoder().decode(SessionContextUsage.self, from: Data(
            #"{"usedTokens":12,"windowTokens":100,"observedAt":1000}"#.utf8
        ))
        var pressed: [SessionActionKind] = []
        let actions = SessionActionPresentation(compact: true, brief: true, compacting: true, notice: nil, sheet: nil)
        let view = RenderedView(VStack {
            RemiSessionActionMenu(actions: actions, start: { pressed.append($0) })
            RemiSessionContextLabel(report)
        }, size: CGSize(width: 320, height: 240), scheme: .light)
        defer { view.close() }
        try await view.settle()
        #expect(view.element("Compacting…") != nil)
        try view.pressNow("Handoff brief")
        #expect(pressed == [.brief])
        #expect(view.shows("Context used"))
        #expect(view.shows("12 of 100 tokens"))
        _ = try view.bitmap()
    }

    @Test func switchingMachinesWithTheSameSessionIDDismissesThePreviousSheet() async throws {
        let store = MachineStore(endpoints: [
            MachineEndpoint(host: "192.0.2.81", port: 28440),
            MachineEndpoint(host: "192.0.2.82", port: 28440),
        ], identity: ClientIdentity(), clientVersion: "test", clientId: "session-actions-switch")
        let session = "same-session"
        let firstMachine = store.machines[0].id
        let secondMachine = store.machines[1].id
        let first = MachineSessionKey(machineID: firstMachine, sessionID: session)
        let second = MachineSessionKey(machineID: secondMachine, sessionID: session)
        let sheet = SessionActionSheet(id: "brief", title: "Handoff brief", text: "Fixture", status: nil, omissions: [])
        store.sessionActionSheets[first] = sheet
        store.sessionActionSheets[second] = sheet

        struct SwitchingView: View {
            let store: MachineStore
            let first: String
            let second: String
            let session: String
            @State private var switched = false

            var body: some View {
                Button("Switch machine") { switched = true }
                    .remiSessionActionSheet(store: store, machineID: switched ? second : first,
                                            sessionID: session, conversation: "same-binding")
            }
        }
        let view = RenderedView(SwitchingView(store: store, first: firstMachine, second: secondMachine, session: session),
                                size: CGSize(width: 320, height: 240))
        defer { view.close() }
        try await view.press("Switch machine")
        #expect(store.sessionActionSheets[first] == nil)
        #expect(store.sessionActionSheets[second] == sheet)
    }

    @Test func sheetsRenderOffscreenAtPhoneTabletAndMacWidths() async throws {
        let brief = SessionActionSheet(id: "brief", title: "Handoff brief",
            text: "Directory: /fixture/atlas\nBranch: feature/empty-list\nChanged entries: 2\n\nLatest final answer\n" +
                String(repeating: "The fixture answer wraps across narrow and wide screens. ", count: 6),
            status: nil, omissions: [.userMessages, .historyTruncated])
        let summary = SessionActionSheet(id: "summary", title: "Compaction summary",
                                         text: "The source work is ready for the next step.", status: nil, omissions: [])
        for (label, width, size) in [
            ("phone", 390.0, DynamicTypeSize.large), ("phone-large", 390.0, .accessibility5),
            ("ipad-compact", 540.0, .large), ("ipad-regular", 768.0, .large), ("mac", 640.0, .large),
        ] {
            for color in [ColorScheme.light, .dark] {
                for sheet in [brief, summary] {
                    var copied: [String] = []
                    let view = RenderedView(
                        RemiSessionActionSheet(sheet: sheet, close: {}, copy: { copied.append($0) })
                            .environment(\.dynamicTypeSize, size),
                        size: CGSize(width: width, height: 600), scheme: color
                    )
                    defer { view.close() }
                    try await view.settle()
                    #expect(view.shows(sheet.title))
                    #expect(view.element("Copy") != nil)
                    #expect(view.element("Close") != nil)
                    #expect(copied.isEmpty)
                    try view.pressNow("Copy")
                    #expect(copied == sheet.text.map { [$0] })
                    let image = try view.bitmap()
                    if let output = ProcessInfo.processInfo.environment["REMI_SESSION_ACTIONS_ARTIFACTS"] {
                        let name = "\(label)-\(color == .dark ? "dark" : "light")-\(sheet.id).png"
                        let data = try #require(image.representation(using: .png, properties: [:]))
                        try data.write(to: URL(fileURLWithPath: output).appendingPathComponent(name))
                    }
                }
            }
        }
    }
}
#endif
