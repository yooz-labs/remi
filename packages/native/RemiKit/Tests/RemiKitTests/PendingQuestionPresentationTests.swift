import Foundation
import SwiftUI
@testable import RemiKit
@testable import RemiUI
import Testing

struct PendingQuestionPresentationTests {
    @Test func queueDisclosureKeepsTwoVisibleUntilExpanded() {
        #expect(RemiQueueDisclosure.visibleCount(total: 0, expanded: false) == 0)
        #expect(RemiQueueDisclosure.visibleCount(total: 1, expanded: false) == 1)
        #expect(RemiQueueDisclosure.visibleCount(total: 5, expanded: false) == 2)
        #expect(RemiQueueDisclosure.hiddenCount(total: 5, expanded: false) == 3)
        #expect(RemiQueueDisclosure.visibleCount(total: 5, expanded: true) == 5)
        #expect(RemiQueueDisclosure.hiddenCount(total: 5, expanded: true) == 0)
    }

    @Test func groupsMachinesAndRequestsDeterministically() throws {
        var zeta = MachineState(
            endpoint: MachineEndpoint(host: "zeta.local", port: 18765),
            displayName: "Zeta"
        )
        zeta.status = .connected
        zeta.sessions = [try session(id: "session-b", name: "Beta", project: "/work/beta", harness: "codex")]
        zeta.questions = [
            try question(id: "question-z", sessionID: "session-b"),
            try question(id: "question-a", sessionID: "session-b"),
        ]

        var alpha = MachineState(
            endpoint: MachineEndpoint(host: "127.0.0.1", port: closedLoopbackPort),
            displayName: "alpha"
        )
        alpha.questions = [try question(id: "question-local", sessionID: "session-a")]

        let groups = RemiPendingQuestionPresentation.groups(machines: [zeta, alpha])

        #expect(groups.map(\.machineName) == ["alpha", "Zeta"])
        #expect(groups[0].transport == .local)
        #expect(groups[0].reachability == .unreachable)
        #expect(groups[1].transport == .direct)
        #expect(groups[1].reachability == .connected)
        #expect(groups[1].items.map(\.questionID) == ["question-a", "question-z"])
    }

    @Test func carriesSessionProjectHarnessAndSubagentContext() throws {
        var machine = MachineState(
            endpoint: MachineEndpoint(host: "studio.local", port: 18765),
            displayName: "Studio"
        )
        machine.sessions = [try session(
            id: "session",
            name: "Native app",
            project: "/Users/me/remi",
            harness: "claude"
        )]
        machine.questions = [try question(id: "question", sessionID: "session", agentID: "reviewer")]

        let item = try #require(RemiPendingQuestionPresentation.groups(
            machines: [machine],
            viewsBySession: [MachineSessionKey(machineID: machine.id, sessionID: "session"): [SessionViewMeta(agentId: "reviewer", agentType: "Code reviewer", active: true)]]
        ).first?.items.first)

        #expect(item.model.sessionName == "Native app")
        #expect(item.model.sessionID == "session")
        #expect(item.projectName == "remi")
        #expect(item.harnessName == "Claude Code")
        #expect(item.conversationName == "Code reviewer")
        #expect(item.destination.agentID == "reviewer")
    }

    @Test func bothGrantShapesArePresentedAsSessionScoped() throws {
        var machine = MachineState(
            endpoint: MachineEndpoint(host: "studio.local", port: 18765),
            displayName: "Studio"
        )
        machine.questions = [try question(
            id: "grant",
            sessionID: "session",
            options: [
                testOption(label: "Allow rule", value: "rule", standingGrant: "addRules"),
                testOption(label: "Allow mode", value: "mode", sessionGrant: "acceptEdits"),
            ]
        )]

        let options = try #require(
            RemiPendingQuestionPresentation.groups(machines: [machine]).first?.items.first?.model.options
        )

        #expect(options.map(\.grantsForSession) == [true, true])
    }

    @Test func unknownAnswerPathRemainsFailClosed() throws {
        var machine = MachineState(
            endpoint: MachineEndpoint(host: "studio.local", port: 18765),
            displayName: "Studio"
        )
        machine.questions = [try question(id: "future", sessionID: "session", answerPath: "future")]

        let model = try #require(
            RemiPendingQuestionPresentation.groups(machines: [machine]).first?.items.first?.model
        )

        #expect(model.terminalOnly)
    }

    @Test func agyHarnessRendersAsAntigravityAcrossPresentationHelpers() throws {
        #expect(RemiHarnessDisplay.name("claude") == "Claude Code")
        #expect(RemiHarnessDisplay.name("codex") == "Codex")
        #expect(RemiHarnessDisplay.name("agy") == "Antigravity")
        #expect(RemiHarnessDisplay.tileSubtitleName("claude") == nil)
        #expect(RemiHarnessDisplay.tileSubtitleName("agy") == "Antigravity")

        var machine = MachineState(
            endpoint: MachineEndpoint(host: "studio.local", port: 18765),
            displayName: "Studio"
        )
        machine.sessions = [try session(
            id: "session-agy",
            name: "Antigravity work",
            project: "/Users/me/remi",
            harness: "agy"
        )]
        machine.questions = [try question(id: "q-agy", sessionID: "session-agy")]

        let item = try #require(
            RemiPendingQuestionPresentation.groups(machines: [machine]).first?.items.first
        )
        #expect(item.harnessName == "Antigravity")
    }

    @Test @MainActor func agyHarnessFormattingAndViewWiringCoversNativeRowsTilesAndHeaders() throws {
        let agySummary = RemiSessionSummary(
            id: "s-agy",
            machineName: "Studio",
            name: "Antigravity task",
            harness: "agy",
            project: "remi",
            status: .working
        )
        let claudeSummary = RemiSessionSummary(
            id: "s-claude",
            machineName: "Studio",
            name: "Claude task",
            harness: "claude",
            project: "remi",
            status: .working
        )
        let codexSummary = RemiSessionSummary(
            id: "s-codex",
            machineName: "Studio",
            name: "Codex task",
            harness: "codex",
            project: "remi",
            status: .working
        )

        #expect(RemiSessionRow(session: agySummary).harnessLabel == "Antigravity")
        #expect(RemiSessionRow(session: claudeSummary).harnessLabel == "Claude Code")
        #expect(RemiSessionRow(session: codexSummary).harnessLabel == "Codex")
        #expect(RemiBoardTile<EmptyView>.subtitleText(for: agySummary) == "Studio · remi · Antigravity")
        #expect(RemiBoardTile<EmptyView>.subtitleText(for: codexSummary) == "Studio · remi · Codex")
        #expect(RemiBoardTile<EmptyView>.subtitleText(for: claudeSummary) == "Studio · remi")

        let nativeRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()

        let rows = try String(
            contentsOf: nativeRoot.appendingPathComponent("RemiKit/Sources/RemiUI/Rows.swift"),
            encoding: .utf8
        )
        let tile = try String(
            contentsOf: nativeRoot.appendingPathComponent("RemiKit/Sources/RemiUI/BoardTile.swift"),
            encoding: .utf8
        )
        let phone = try String(
            contentsOf: nativeRoot.appendingPathComponent("iPhone/SessionScreen.swift"),
            encoding: .utf8
        )
        let macDetail = try String(
            contentsOf: nativeRoot.appendingPathComponent("Mac/MacSessionDetail.swift"),
            encoding: .utf8
        )
        let macRoot = try String(
            contentsOf: nativeRoot.appendingPathComponent("Mac/MacLiveRootView.swift"),
            encoding: .utf8
        )

        #expect(rows.contains("RemiHarnessDisplay.name(session.harness)"))
        #expect(!rows.contains("Text(session.harness)"))
        #expect(tile.contains("RemiHarnessDisplay.tileSubtitleName(session.harness)"))
        #expect(phone.contains("harness: RemiHarnessDisplay.name(harness)"))
        #expect(macDetail.contains("metadataLabel(RemiHarnessDisplay.name(session.harness), systemImage: \"cpu\")"))
        #expect(!macDetail.contains("metadataLabel(session.harness, systemImage: \"cpu\")"))
        #expect(macRoot.contains("Text(RemiHarnessDisplay.name(session.harness))"))
        #expect(macRoot.contains("var parts = [session.name, RemiHarnessDisplay.name(session.harness), statusLabel]"))
        #expect(!macRoot.contains("Text(session.harness)"))
        #expect(!macRoot.contains("[session.name, session.harness, statusLabel]"))
    }

    private func session(id: String, name: String, project: String, harness: String) throws -> DiscoverableSession {
        let object: [String: Any] = [
            "sessionId": id,
            "name": name,
            "projectPath": project,
            "status": "active",
            "source": "daemon",
            "harness": harness,
        ]
        return try JSONDecoder().decode(DiscoverableSession.self, from: JSONSerialization.data(withJSONObject: object))
    }

    private func question(
        id: String,
        sessionID: String,
        agentID: String? = nil,
        answerPath: String = "structured",
        options: [[String: Any]] = [
            testOption(label: "Yes", value: "yes", isYes: true),
            testOption(label: "No", value: "no", isNo: true),
        ]
    ) throws -> QuestionMessage {
        var question: [String: Any] = [
            "id": id,
            "text": "Proceed with the request?",
            "options": options,
            "allowsFreeText": false,
            "isAnswered": false,
            "answerPath": answerPath,
            "kind": "permission",
        ]
        if let agentID { question["agentId"] = agentID }
        let object: [String: Any] = [
            "type": "question",
            "id": "message-\(id)",
            "timestamp": "2026-10-10T00:00:00Z",
            "question": question,
            "sessionId": sessionID,
        ]
        return try JSONDecoder().decode(QuestionMessage.self, from: JSONSerialization.data(withJSONObject: object))
    }

}

private func testOption(
    label: String,
    value: String,
    isYes: Bool = false,
    isNo: Bool = false,
    standingGrant: String? = nil,
    sessionGrant: String? = nil
) -> [String: Any] {
    [
        "label": label,
        "value": value,
        "isRecommended": false,
        "isYes": isYes,
        "isNo": isNo,
        "description": NSNull(),
        "suggestionIndex": NSNull(),
        "standingGrant": standingGrant ?? NSNull(),
        "sessionGrant": sessionGrant ?? NSNull(),
    ]
}
