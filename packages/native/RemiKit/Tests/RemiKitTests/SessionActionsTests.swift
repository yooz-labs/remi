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
        store.receive(.composerAttachment(sessionID: sessionID, ComposerAttachment(hello), socket: socket),
                      from: endpoint, generation: generation)
        #expect(store.sessionActions(machineID: machineID, sessionID: sessionID).brief)

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let listing = { try FileManager.default.contentsOfDirectory(atPath: directory.path).sorted() }
        let before = try listing()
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
            #expect(try listing() == before)
            store.dismissSessionActions(machineID: machineID, sessionID: sessionID)
            try receive(sessionID, socket)
            #expect(store.sessionActionSheets.isEmpty)
            #expect(store.sessionActionPresentations.isEmpty)
            #expect(try listing() == before)
        }
        if let output = ProcessInfo.processInfo.environment["REMI_SESSION_ACTIONS_ARTIFACTS"] {
            let receipt = "Isolated Swift fixture directory\nbefore: \(before)\nafter: \(try listing())\nBoth sentinel results removed on dismissal; late results ignored.\n"
            try receipt.write(to: URL(fileURLWithPath: output).appendingPathComponent("container.txt"),
                              atomically: true, encoding: .utf8)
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
