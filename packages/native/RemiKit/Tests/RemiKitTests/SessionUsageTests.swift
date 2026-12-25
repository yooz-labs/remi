#if os(macOS)
import AppKit
#endif
import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

#if DEBUG
/// Usage on sessions and in the Inbox (#1790) through the real store: hellos, session lists and usage
/// snapshots are the golden fixtures with edits, and enter where the socket hands them over.
@MainActor
final class SessionUsageMachines {
    struct Machine {
        var capabilities = ["session_profiles", "profile_status", "profile_usage"]
        var provesKey = true
    }

    let store: MachineStore
    let endpoints: [MachineEndpoint]
    let defaults: UserDefaults
    private let suite: String
    private let machines: [Machine]
    private(set) var requests: [ProfileUsageRequestMessage] = []
    /// The clock of this device and of every machine.
    var now = ProfileUsageTests.now

    init(_ machines: [Machine] = [Machine()], names: [String] = ["Studio", "Laptop", "Mini"]) throws {
        self.machines = machines
        endpoints = machines.indices.map { MachineEndpoint(host: "192.0.2.\($0 + 50)", port: 28100) }
        suite = "live.yooz.remi.tests.usage.\(UUID().uuidString)"
        defaults = try #require(UserDefaults(suiteName: suite))
        store = MachineStore(endpoints: endpoints, identity: ClientIdentity(), clientVersion: "test", clientId: "usage")
        store.ownedSuppressConnectionStart = true
        store.restoreDismissedUsageNotices(from: defaults)
        store.profileUsageNow = { [weak self] in self?.now ?? .distantPast }
        store.profileFrameSender = { [weak self] data in
            if let request = try? JSONDecoder().decode(ProfileUsageRequestMessage.self, from: data) { self?.requests.append(request) }
            return .handedOff
        }
        store.start()
        for index in machines.indices { try admit(index, name: names[index]) }
    }

    func close() {
        store.stop()
        defaults.removePersistentDomain(forName: suite)
    }

    func id(_ index: Int = 0) -> String { store.machines.first { $0.endpoint == endpoints[index] }?.id ?? "" }

    func admit(_ index: Int, name: String) throws {
        let endpoint = endpoints[index]
        let key = machines[index].provesKey ? Data(repeating: UInt8(index + 1), count: 32) : nil
        store.ownedObserveParentHello(endpoint, key: key)
        let machine = try key.map { key in
            ["id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": name, "platform": "darwin",
             "remiVersion": "0.9.8", "harnesses": ["claude"], "capabilities": []] as [String: Any]
        }
        let hello = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil, "sessionId": nil, "capabilities": machines[index].capabilities, "machine": machine,
        ])
        store.receive(.hello(try JSONDecoder().decode(HelloAckMessage.self, from: hello), authorityPublicKey: key),
                      from: endpoint, generation: try generation(index))
    }

    /// The socket of a machine goes, as when the network changes. The next hello is on a new one.
    func disconnect(_ index: Int = 0) throws {
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: endpoints[index], generation: try generation(index))
    }

    func status(_ status: String, of session: Int = 0) throws {
        let message = try JSONDecoder().decode(RemiStatusMessage.self, from: JSONSerialization.data(withJSONObject: [
            "type": "remi_status", "id": "owned", "timestamp": "owned", "sessionId": "session-\(session)", "status": ["sessionStatus": status],
        ]))
        store.receive(.remiStatus(message), from: endpoints[0], generation: try generation(0))
    }

    private func generation(_ index: Int) throws -> UUID { try #require(store.connectionGenerations[endpoints[index]]) }

    /// One session for each profile id; nil is the default sign-in, which the wire leaves out.
    func list(_ profiles: [String?], on index: Int = 0, harness: String? = "codex", wait: [String: Any]? = nil) throws {
        let base = try #require(JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture("session_list_response_limit_wait")) as? [String: Any])
        let template = try #require((base["sessions"] as? [[String: Any]])?.first)
        let sessions = profiles.enumerated().map { offset, profile in
            var session = template
            session["sessionId"] = "session-\(offset)"
            session["harness"] = harness
            session["limitWait"] = wait
            session["profile"] = profile.map { ["id": $0, "label": $0.capitalized] }
            return session
        }
        let list = try JSONDecoder().decode(SessionListResponse.self,
            from: FixtureConformanceTests.edited("session_list_response_limit_wait", [
                "sessions": sessions, "requestId": store.openSessionLists[endpoints[index]]?.requestID ?? "unasked",
            ]))
        store.receive(.sessions(list), from: endpoints[index], generation: try generation(index))
    }

    struct Window {
        var id = "codex:secondary"
        var minutes: Int? = 10_080
        var used: Double?
        var resetsIn: TimeInterval?
    }

    /// Answers the request of the machine, or pushes an update once it did. `clock` is how far the machine's
    /// clock is ahead of this device.
    func report(_ rows: [String: [Window]], on index: Int = 0, billing: String = "subscription", warn: Int = 90,
                clock: TimeInterval = 0) throws {
        let now = now.addingTimeInterval(clock)
        let profiles: [[String: Any]] = rows.sorted { $0.key < $1.key }.map { id, windows in
            ["id": id, "label": id.capitalized, "billing": billing, "refreshSource": "codex",
             "thresholds": ["warn": warn, "offer": 95],
             "windows": windows.map { window in
                 var object: [String: Any] = ["id": window.id, "source": window.id.components(separatedBy: ":")[0],
                                              "observedAt": (now.timeIntervalSince1970 - 240) * 1_000]
                 object["lengthMinutes"] = window.minutes
                 object["usedPercent"] = window.used
                 object["resetsAt"] = window.resetsIn.map { (now.timeIntervalSince1970 + $0).rounded(.up) }
                 return object
             }]
        }
        var edits: [String: Any?] = ["profiles": profiles, "timestamp": WireTimestamp.string(from: now)]
        if store.profileUsageIsCurrent(machineID: id(index)) {
            let update = try JSONDecoder().decode(ProfileUsageUpdateMessage.self,
                from: FixtureConformanceTests.edited("profile_usage_update", edits))
            store.receive(.profileUsageUpdate(update), from: endpoints[index], generation: try generation(index))
        } else {
            store.requestProfileUsage(machineID: id(index))
            edits["requestId"] = try #require(requests.last?.id)
            let response = try JSONDecoder().decode(ProfileUsageResponseMessage.self,
                from: FixtureConformanceTests.edited("profile_usage_response", edits))
            store.receive(.profileUsageResponse(response), from: endpoints[index], generation: try generation(index))
        }
        #expect(store.lastKnownProfileUsage(machineID: id(index)).count == rows.count)
    }

    func signal(_ session: Int = 0, on index: Int = 0) throws -> SessionUsageSignal? {
        let machine = try #require(store.machine(withIdentifier: id(index)))
        return store.sessionUsageSignal(machineID: machine.id,
            session: try #require(machine.sessions.first { $0.sessionId == "session-\(session)" }))
    }

    /// The row's summary, as both roots build it.
    func summary(_ session: Int = 0, on index: Int = 0, name: String = "Fix empty list", questions: Int = 0) throws -> RemiSessionSummary {
        RemiSessionSummary(id: "session-\(session)", machineID: id(index), machineName: "Studio", name: name, harness: "codex",
            project: "atlas-web", status: questions > 0 ? .needsYou : .working, lastMessage: "Reading the list view",
            openQuestionCount: questions, isLive: true,
            profileBadge: RemiSessionProfileBadge(evidence: store.sessionProfileEvidence(machineID: id(index), sessionID: "session-\(session)")),
            usage: try signal(session, on: index))
    }
}

@MainActor @Suite(.serialized)
struct SessionUsageTests {
    typealias Window = SessionUsageMachines.Window

    struct Case: Sendable, CustomTestStringConvertible {
        let testDescription: String
        let windows: [Window]
        var billing = "subscription"
        let marker: String?
    }

    nonisolated static let cases = [
        Case(testDescription: "below the threshold", windows: [.init(used: 89.9, resetsIn: 900)], marker: nil),
        Case(testDescription: "at the threshold", windows: [.init(used: 90, resetsIn: 900)], marker: "Weekly 90%"),
        Case(testDescription: "above it, rounded down", windows: [.init(used: 91.9, resetsIn: 900)], marker: "Weekly 91%"),
        Case(testDescription: "reset passed", windows: [.init(used: 97, resetsIn: -1)], marker: nil),
        Case(testDescription: "reset unknown", windows: [.init(used: 97)], marker: nil),
        Case(testDescription: "no percentage", windows: [.init(resetsIn: 900)], marker: nil),
        Case(testDescription: "no numbers", windows: [], marker: nil),
        Case(testDescription: "the largest wins", windows: [
            .init(used: 91, resetsIn: 900), .init(id: "codex:primary", minutes: 300, used: 96, resetsIn: 600),
        ], marker: "5-hour 96%"),
        Case(testDescription: "a passed window does not hide the current one", windows: [
            .init(used: 91, resetsIn: 900), .init(id: "codex:primary", minutes: 300, used: 99, resetsIn: -1),
        ], marker: "Weekly 91%"),
        Case(testDescription: "billed per request", windows: [.init(used: 97, resetsIn: 900)], billing: "api_key", marker: nil),
    ]

    @Test(arguments: cases) func markerFollowsTheLargestCurrentWindow(_ expected: Case) throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        try machines.list(["work", nil])
        try machines.report(["work": expected.windows], billing: expected.billing)
        #expect(try machines.signal()?.text == expected.marker)
        #expect(machines.store.profileUsageNotices.count == (expected.marker == nil ? 0 : 1))
        #expect(try machines.signal(1) == nil, "The default sign-in reported nothing")
    }

    /// One profile can hold the limits of two agents.
    @Test(arguments: [("claude", "Weekly 91%"), ("codex", "5-hour 96%"), ("new-agent", nil), (nil, nil)] as [(String?, String?)])
    func usageMarkerCountsOnlyTheWindowsOfTheSessionsOwnAgent(harness: String?, marker: String?) throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        try machines.list(["work"], harness: harness)
        try machines.report(["work": [.init(id: "claude:sevenDay", used: 91, resetsIn: 900),
                                      .init(id: "codex:primary", minutes: 300, used: 96, resetsIn: 600)]])
        #expect(try machines.signal()?.text == marker)
        #expect(machines.store.profileUsageNotices.map(\.text) == ["Work on Studio: 5-hour window 96% used"],
                "The Inbox speaks of the profile")
        machines.now += 600
        #expect(try machines.signal()?.text == (harness == "claude" ? "Weekly 91%" : nil))
        #expect(machines.store.profileUsageNotices.map(\.text) == ["Work on Studio: weekly window 91% used"])
    }

    @Test func markerGoesWhenTheMachinesClockReachesTheReset() throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        try machines.list([nil])
        try machines.report(["default": [.init(used: 91, resetsIn: 600)]])
        let signal = try #require(try machines.signal())
        #expect(signal.accessibilityLabel == "Weekly window, 91 percent used, Reported by Codex, 4 minutes ago")
        #expect(machines.store.nextUsageSignalReset == machines.now.addingTimeInterval(600))
        machines.now += 599
        #expect(try machines.signal() != nil)
        machines.now += 1
        #expect(try machines.signal() == nil)
        #expect(machines.store.nextUsageSignalReset == nil && machines.store.profileUsageNotices.isEmpty)
    }

    @Test func twoMachinesWithOneProfileIDStayApart() throws {
        let machines = try SessionUsageMachines([.init(), .init()])
        defer { machines.close() }
        for index in 0...1 { try machines.list(["work"], on: index) }
        try machines.report(["work": [.init(used: 95, resetsIn: 900)]], on: 0)
        #expect(try machines.signal(on: 1) == nil)
        try machines.report(["work": [.init(used: 12, resetsIn: 900)]], on: 1)
        #expect(try machines.signal(on: 0)?.text == "Weekly 95%")
        #expect(try machines.signal(on: 1) == nil)
        #expect(machines.store.profileUsageNotices.map(\.text) == ["Work on Studio: weekly window 95% used"])
    }

    /// The row and the usage must both be of now, or the marker of another profile would show.
    @Test func markerNeedsARowAndUsageOfThisConnection() throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        let usage: [String: [Window]] = ["work": [.init(used: 91, resetsIn: 900)], "default": [.init(used: 97, resetsIn: 900)]]
        try machines.list(["work", nil])
        try machines.report(usage)
        #expect(try machines.signal()?.text == "Weekly 91%")
        #expect(try machines.signal(1)?.text == "Weekly 97%")

        try machines.admit(0, name: "Studio")
        #expect(try machines.signal() == nil && machines.signal(1) == nil, "Kept from before the hello")
        try machines.list(["work", nil])
        #expect(try machines.signal()?.text == "Weekly 91%", "The same socket still has its usage")

        try machines.list([])
        #expect(try machines.signal() == nil && machines.signal(1) == nil, "The latest list has neither row")

        try machines.disconnect()
        #expect(try machines.signal() == nil)
        try machines.admit(0, name: "Studio")
        try machines.list(["work", nil])
        #expect(try machines.signal() == nil && machines.signal(1) == nil, "The usage is of the last connection")
        try machines.report(usage)
        #expect(try machines.signal()?.text == "Weekly 91%")
    }

    /// What the host sends for a wait today: only since when.
    nonisolated static var wait: [String: Any] { ["since": 1_767_225_600_000] }

    @Test func waitTakesThePlaceOfTheMarkerAndNamesOnlyAKnownTime() throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        try machines.list(["work"], harness: "claude", wait: Self.wait)
        #expect(try machines.signal()?.text == "Waiting for the usage reset")
        func report(_ used: Double, weekly: Double = 40, codex: Double = 20) throws {
            try machines.report(["work": [.init(id: "claude:fiveHour", minutes: 300, used: used, resetsIn: 3_600),
                                          .init(id: "claude:sevenDay", used: weekly, resetsIn: 7_200),
                                          .init(id: "codex:primary", minutes: 300, used: codex, resetsIn: 9_000)]])
        }
        func continues(in seconds: TimeInterval) -> String {
            "Waiting for the usage reset; Claude Code continues at "
                + machines.now.addingTimeInterval(seconds).formatted(Date.FormatStyle().hour().minute())
        }
        try report(97, codex: 100)
        #expect(try machines.signal()?.text == "Waiting for the usage reset", "No window of its own is used up")
        try report(100, codex: 100)
        let wait = try #require(try machines.signal())
        #expect(wait.isWait && wait.text == continues(in: 3_600) && wait.accessibilityLabel == wait.text)
        try report(100, weekly: 100)
        #expect(try machines.signal()?.text == continues(in: 7_200), "Both must reset")
        try machines.list(["work"], harness: "claude",
                          wait: ["since": 1_767_225_600_000, "continuesAt": (machines.now.timeIntervalSince1970 + 1_800) * 1_000])
        #expect(try machines.signal()?.text == continues(in: 1_800), "Its own time comes first")
        machines.now += 7_200
        #expect(try machines.signal()?.text == "Waiting for the usage reset", "A time that has passed is not known")
        machines.now -= 7_200
        try machines.list(["work"], harness: "claude", wait: ["since": "unreadable"])
        #expect(try machines.signal()?.text == "5-hour 100%", "An unreadable wait costs neither the session nor its marker")
        try machines.list(["work"], harness: "claude")
        #expect(try machines.signal()?.isWait == false)
    }

    @Test func waitNeedsNoProfilesAndTheFixtureDecodes() throws {
        let machines = try SessionUsageMachines([.init(capabilities: [])])
        defer { machines.close() }
        try machines.list([nil], wait: Self.wait)
        #expect(try machines.signal()?.isWait == true)
        let list = try JSONDecoder().decode(SessionListResponse.self, from: FixtureConformanceTests.fixture("session_list_response_limit_wait"))
        #expect(list.sessions.map(\.limitWait?.continuesAt) == [nil, 1_767_236_400_000])
        #expect(list.sessions.allSatisfy { $0.limitWait?.since == 1_767_225_600_000 })
    }

    /// The host sends no list when a wait begins or ends; a change of status is the only sign.
    @Test func aUsageWaitIsLookedForWhenAStatusChangesOnTheScreen() throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        let store = machines.store
        func asked(_ body: () throws -> Void) rethrows -> Int {
            let before = store.ownedSessionListRequests
            try body()
            return store.ownedSessionListRequests - before
        }
        try machines.list([nil, nil])
        #expect(try asked { try machines.status("thinking") } == 0, "No list is on the screen")
        let list = UUID(), detail = UUID()
        #expect(asked { store.showUsageSurface(list, session: nil) } == 1, "What changed meanwhile")
        try machines.list([nil, nil])

        #expect(try asked { try machines.status("idle") } == 1, "A wait can begin without one before")
        #expect(try asked { for status in ["thinking", "idle", "thinking"] { try machines.status(status) } } == 0, "One is open")
        #expect(try asked { try machines.list([nil, nil], wait: Self.wait) } == 1, "One more for what changed meanwhile")
        #expect(try asked { try machines.list([nil, nil], wait: Self.wait) } == 0)
        #expect(try machines.signal()?.isWait == true)
        #expect(try asked { try machines.status("thinking") } == 0, "The same status")

        store.hideUsageSurface(list)
        store.showUsageSurface(detail, session: store.sessionKey(machineID: machines.id(), sessionID: "session-0"))
        #expect(try asked { try machines.status("idle", of: 1) } == 0, "Another session is on the screen")
        #expect(try asked { try machines.status("idle") } == 1)
        try machines.list([nil, nil])
        #expect(try machines.signal() == nil)
    }

    @Test func aMachineWithoutUsageIsNotAskedForItsListAgain() throws {
        let machines = try SessionUsageMachines([.init(capabilities: [])])
        defer { machines.close() }
        machines.store.showUsageSurface(UUID(), session: nil)
        try machines.list([nil])
        let before = machines.store.ownedSessionListRequests
        try machines.status("thinking")
        #expect(machines.store.ownedSessionListRequests == before)
    }

    @Test func usageDismissalStaysOnThisDeviceUntilTheNextPeriod() throws {
        let phone = try SessionUsageMachines(), pad = try SessionUsageMachines()
        defer { phone.close(); pad.close() }
        for device in [phone, pad] { try device.report(["work": [.init(used: 91, resetsIn: 900)]]) }
        phone.store.dismissUsageNotice(try #require(phone.store.profileUsageNotices.first))
        #expect(phone.store.profileUsageNotices.isEmpty)
        #expect(pad.store.profileUsageNotices.count == 1)
        try phone.report(["work": [.init(used: 97, resetsIn: 900)]])
        #expect(phone.store.profileUsageNotices.isEmpty, "The same period stays dismissed")

        // The next start of the app reads what this device dismissed.
        let restarted = try SessionUsageMachines()
        defer { restarted.close() }
        restarted.store.restoreDismissedUsageNotices(from: phone.defaults)
        try restarted.report(["work": [.init(used: 97, resetsIn: 900)]])
        #expect(restarted.store.profileUsageNotices.isEmpty)
        try restarted.report(["work": [.init(used: 97, resetsIn: 9_000)]])
        #expect(restarted.store.profileUsageNotices.count == 1, "A later reset is a new period")

        #expect(phone.store.removeMachine(phone.endpoints[0]))
        #expect(phone.store.dismissedUsageNotices.isEmpty, "Forgetting the machine forgets it too")
    }

    @Test func usageDismissalOfOneMachineIsNotJudgedByTheClockOfAnother() throws {
        let machines = try SessionUsageMachines([.init(), .init()])
        defer { machines.close() }
        let near: [String: [Window]] = ["work": [.init(used: 91, resetsIn: 900)]]
        try machines.report(near, on: 0, clock: 7_200)
        try machines.report(near, on: 1)
        for name in ["Laptop", "Studio"] {
            machines.store.dismissUsageNotice(try #require(machines.store.profileUsageNotices.first { $0.text.contains(name) }))
        }
        #expect(machines.store.profileUsageNotices.isEmpty, "The clock of Studio is past the reset on Laptop")
        #expect(machines.store.dismissedUsageNotices.count == 2)
    }

    /// Through the functions that every Inbox badge, the Inbox itself and the menu bar read.
    @Test func aUsageNoticeNeverCountsAsWaiting() throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        let store = machines.store
        func shown() -> [Int?] { [RemiInboxPresentation.waitingCount(in: store), RemiMenuBarStatus(store: store).count] }
        try machines.list(["work"])
        try machines.report(["work": [.init(used: 91, resetsIn: 900)]])
        #expect(store.profileUsageNotices.count == 1)
        #expect(shown() == [0, nil])
        #expect(RemiMenuBarStatus(store: store).base == .calm)

        let question = try JSONDecoder().decode(QuestionMessage.self,
            from: FixtureConformanceTests.edited("question", ["sessionId": "session-0"]))
        store.receive(.question(question), from: machines.endpoints[0],
                      generation: try #require(store.connectionGenerations[machines.endpoints[0]]))
        #expect(shown() == [1, 1], "Only the question")
        store.dismissUsageNotice(try #require(store.profileUsageNotices.first))
        #expect(shown() == [1, 1])
    }

    #if os(macOS)
    private struct Tile: View {
        let session: RemiSessionSummary
        @State private var draft = SessionDraft("")
        @FocusState private var focus: String?

        var body: some View {
            RemiBoardTile<EmptyView>(session: session, tileKey: "tile", size: .row, isPinned: false,
                entries: [.agent(id: "a", text: "Reading the list view")], draft: draft, focus: $focus, onOpen: {},
                onSend: { _ in true }, onTogglePin: {}, extras: RemiBoardTileExtras())
        }
    }

    /// The marker and the wait belong to the row or the tile; neither is an element of its own, also on a
    /// tile that is too narrow to show the marker.
    @Test(arguments: [420, 210]) func voiceOverReadsUsageAsPartOfTheSession(width: Int) async throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        try machines.report(["work": [.init(used: 91, resetsIn: 900)]])
        for wait in [nil, ["since": 1_767_225_600_000]] as [[String: Any]?] {
            try machines.list(["work"], wait: wait)
            let summary = try machines.summary(), usage = try #require(summary.usage)
            #expect(usage.isWait == (wait != nil))
            #expect(PhoneDrawerSessionPresentation(session: summary).accessibilityLabel.contains(usage.accessibilityLabel))
            let view = RenderedView(Tile(session: summary), size: CGSize(width: width, height: 160))
            defer { view.close() }
            try await view.settle()
            let speaking = view.elements.filter { $0.text.contains(usage.accessibilityLabel) || $0.text == usage.text }
            #expect(speaking.count == 1 && speaking.first?.text.hasPrefix("Fix empty list, Studio, atlas-web") == true,
                    "\(speaking.map(\.text))")
        }
    }

    /// Beside the subtitle when both fit whole, below it otherwise, and gone when the marker itself does not fit.
    @Test func usageMarkerOnATileTakesALineOnlyWhenItNeedsOne() throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        try machines.list(["work"])
        func heights() throws -> [CGFloat] {
            let summary = try machines.summary()
            return stride(from: 420, through: 60, by: -10).map { width in
                let host = NSHostingView(rootView: Tile(session: summary).frame(width: width).fixedSize(horizontal: false, vertical: true))
                host.layoutSubtreeIfNeeded()
                return host.fittingSize.height
            }
        }
        let calm = try heights()
        try machines.report(["work": [.init(used: 91, resetsIn: 900)]])
        let added = zip(try heights(), calm).map { $0 - $1 }
        let steps = added.reduce(into: [Bool]()) { steps, height in if steps.last != (height > 0) { steps.append(height > 0) } }
        #expect(steps == [false, true, false], "From wide to narrow: \(added)")
        #expect(added.allSatisfy { $0 == 0 || (8...20).contains($0) }, "One line at most: \(added)")
    }

    private struct SessionList: View {
        let store: MachineStore
        var isShown = true
        var body: some View { Text("Sessions").remiShowsSessionUsage(of: store, isShown: isShown) }
    }

    @Test func aSessionListAsksEachMachineForUsageOncePerConnection() async throws {
        let machines = try SessionUsageMachines([
            .init(), .init(capabilities: ["session_profiles", "profile_status"]), .init(provesKey: false),
        ])
        defer { machines.close() }
        machines.store.profileUsageTimeout = .milliseconds(50)
        func show(_ isShown: Bool = true) async throws {
            let view = RenderedView(SessionList(store: machines.store, isShown: isShown), size: CGSize(width: 200, height: 60))
            defer { view.close() }
            try await view.settle()
        }
        #expect(machines.requests.isEmpty, "Nothing asks before a list is on the screen")
        try await show(false)
        #expect(machines.requests.isEmpty && machines.store.usageSurfaces.isEmpty, "A hidden column asks for nothing")
        try await show()
        #expect(machines.requests.count == 1)
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while machines.store.profileUsageListFailure(machineID: machines.id()) == nil, .now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(machines.store.profileUsageListFailure(machineID: machines.id()) == .timedOut)
        try await show()
        #expect(machines.requests.count == 1, "A failure is not asked again on this connection")
        try machines.admit(0, name: "Studio")
        try await show()
        #expect(machines.requests.count == 1, "A second hello on the same socket is the same connection")
        try machines.disconnect()
        try machines.admit(0, name: "Studio")
        try await show()
        #expect(machines.requests.count == 2)
        #expect(machines.store.usageSurfaces.isEmpty, "Each list left the screen")
        #expect(machines.requests.allSatisfy { $0.type == "profile_usage_request" })
    }

    /// A tap on a warning can start the app while the machine is away: no hello, so no capabilities yet.
    @Test func theUsageOfAMachineThatIsAwaySaysSo() async throws {
        let store = MachineStore(endpoints: [MachineEndpoint(host: "192.0.2.90", port: 28100)], identity: ClientIdentity(),
                                 clientVersion: "test", clientId: "usage")
        let view = RenderedView(RemiMachineUsageView(store: store, machineID: try #require(store.machines.first?.id)),
                                size: CGSize(width: 480, height: 400))
        defer { view.close() }
        try await view.settle()
        #expect(view.shows("Offline. Connect to see profile usage."))
    }

    private struct Marker: View {
        let machines: SessionUsageMachines
        var body: some View {
            Group {
                if let usage = try? machines.signal() { RemiSessionUsageLabel(usage) } else { Text("Calm") }
            }
            .remiKeepsUsageSignalsCurrent(in: machines.store)
        }
    }

    @Test func aShownUsageMarkerLeavesTheScreenAtItsReset() async throws {
        let machines = try SessionUsageMachines()
        defer { machines.close() }
        machines.now = Date()
        machines.store.profileUsageNow = { Date() }
        try machines.list([nil])
        try machines.report(["default": [.init(used: 91, resetsIn: 2)]])
        let view = RenderedView(Marker(machines: machines).environment(\.scenePhase, .active), size: CGSize(width: 200, height: 60))
        defer { view.close() }
        try await view.settle()
        #expect(view.shows("91 percent used"))
        let deadline = ContinuousClock.now.advanced(by: .seconds(10))
        while !view.shows("Calm"), .now < deadline { try await view.settle() }
        #expect(view.shows("Calm"))
    }
    #endif
}
#endif
