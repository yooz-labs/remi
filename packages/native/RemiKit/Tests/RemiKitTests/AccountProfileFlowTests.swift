import Foundation
import RemiUI
import Testing
@testable import RemiKit

#if DEBUG
/// The profile picker, create flow and badges (#1788, ADR 0051 A5) through the real store, draft
/// and presentation. Events enter at the store's post-verification seam, as the other store
/// suites do; outgoing frames are read from `profileFrameSender` in place of a socket. Every
/// reply is built from the shared golden fixtures.
@MainActor
struct AccountProfileFlowTests {
    static let studio = MachineEndpoint(host: "192.0.2.30", port: 28100)
    static let laptop = MachineEndpoint(host: "192.0.2.31", port: 28100)
    static let authority = Data(repeating: 7, count: 32)

    final class FrameLog {
        var frames: [[String: Any]] = []
        var result: RemiConnection.ChatSendResult = .handedOff

        func of(_ type: String) -> [[String: Any]] { frames.filter { $0["type"] as? String == type } }
        var lookups: [[String: Any]] { of("session_profiles_request") }
        var creates: [[String: Any]] { of("create_session_request") }
    }

    private func makeStore(_ endpoints: [MachineEndpoint]) -> (MachineStore, FrameLog) {
        let store = MachineStore(endpoints: endpoints, identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        let log = FrameLog()
        store.profileFrameSender = { data in
            if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { log.frames.append(object) }
            return log.result
        }
        store.start()
        return (store, log)
    }

    /// Admits `endpoint` with a hello made from the golden `hello_ack_profile` (capable) or
    /// `hello_ack_legacy` fixture. `extra` capabilities are added to a capable or legacy ack.
    @discardableResult
    private func admit(_ store: MachineStore, _ endpoint: MachineEndpoint, capable: Bool,
                       extra: [String] = ["workspaces"], authority: Data? = nil) throws -> UUID {
        let generation = try #require(store.connectionGenerations[endpoint])
        var changes: [String: Any?] = ["profile": nil, "sessionId": nil, "harnesses": ["claude", "codex"],
                                       "capabilities": (capable ? ["session_profiles"] : []) + extra]
        if let authority {
            changes["machine"] = ["id": try MachineIdentityVerifier.machineID(forPublicKey: authority),
                                  "name": "Unit Mac", "platform": "darwin", "remiVersion": "0.9.1",
                                  "harnesses": ["claude"], "capabilities": []]
            store.ownedObserveParentHello(endpoint, key: authority)
        }
        let hello = try JSONDecoder().decode(HelloAckMessage.self,
            from: FixtureConformanceTests.edited(capable ? "hello_ack_profile" : "hello_ack_legacy", changes))
        store.receive(.hello(hello, authorityPublicKey: authority), from: endpoint, generation: generation)
        #expect(store.machine(withIdentifier: endpoint.id)?.status == .connected)
        return generation
    }

    private func profiles(_ entries: [(String, String, [String])]) -> [[String: Any]] {
        entries.map { ["id": $0.0, "label": $0.1, "harnesses": $0.2] }
    }

    private func lookupReply(_ requestID: String, _ offered: [[String: Any]], default chosen: [String: Any]? = nil,
                             refused: String? = nil) throws -> SessionProfilesResponseMessage {
        try JSONDecoder().decode(SessionProfilesResponseMessage.self,
            from: FixtureConformanceTests.edited("session_profiles_response",
                ["requestId": requestID, "profiles": offered, "default": chosen, "refused": refused]))
    }

    private func createReply(_ requestID: String, success: Bool, error: String? = nil,
                             sessionID: String? = "fixture-session-id",
                             profile: [String: Any]? = nil) throws -> CreateSessionResponseMessage {
        try JSONDecoder().decode(CreateSessionResponseMessage.self,
            from: FixtureConformanceTests.edited("create_session_response_profile",
                ["requestId": requestID, "success": success, "error": error, "sessionId": success ? sessionID : nil,
                 "port": nil, "profile": profile]))
    }

    private func census(_ name: String, edits: (inout [[String: Any]]) -> Void = { _ in }) throws -> SessionListResponse {
        let base = try #require(JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture(name)) as? [String: Any])
        var sessions = try #require(base["sessions"] as? [[String: Any]])
        edits(&sessions)
        return try JSONDecoder().decode(SessionListResponse.self,
            from: FixtureConformanceTests.edited(name, ["sessions": sessions]))
    }

    private var fixtureProfiles: [[String: Any]] {
        profiles([("default", "Default sign-in", ["claude", "codex"]), ("work", "Work", ["claude"]),
                  ("lab", "Lab", ["codex"])])
    }

    @Test func profilePickerIsCapabilityAndHarnessBound() throws {
        // A route without the capability keeps the legacy sheet: no lookup, no profile, no profile create.
        do {
            let (store, log) = makeStore([Self.studio])
            defer { store.stop() }
            try admit(store, Self.studio, capable: false)
            let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
                preferredRepository: "/src/remi", store: store)
            #expect(!draft.usesProfiles)
            #expect(draft.profileLookup == .idle)
            #expect(draft.canCreate)
            #expect(!draft.createInProfile())
            draft.commitDestination()
            #expect(log.frames.isEmpty)
        }

        let (store, log) = makeStore([Self.studio, Self.laptop])
        defer { store.stop() }
        let studioGeneration = try admit(store, Self.studio, capable: true)
        try admit(store, Self.laptop, capable: true)
        let studioID = try #require(store.machine(withIdentifier: Self.studio.id)).id
        let laptopID = try #require(store.machine(withIdentifier: Self.laptop.id)).id
        let draft = NewSessionDraft(machines: store.machines,
            recentRepositoriesByMachine: [laptopID: [RecentRepository(repository: "/src/client", name: "client",
                lastUsedAt: "2026-11-27T01:57:39.317Z")]],
            preferredMachineID: studioID, preferredRepository: "/src/remi", store: store)
        #expect(draft.usesProfiles)
        let first = try #require(log.lookups.last)
        #expect(first["directory"] as? String == "/src/remi")
        #expect(!draft.canCreate, "Loading blocks Create")

        // Only the offered default is preselected, with the machine's reason.
        store.receive(.sessionProfiles(try lookupReply(first["id"] as! String, fixtureProfiles,
            default: ["id": "work", "source": "folder"])), from: Self.studio, generation: studioGeneration)
        #expect(draft.selectedProfileID == "work")
        #expect(draft.profileReason == "From this folder's mapping")
        #expect(draft.canCreate)

        // Another harness recalculates eligibility and never keeps an ineligible profile.
        draft.harness = "codex"
        #expect(draft.selectedProfileID == nil)
        #expect(!draft.canCreate)
        #expect(draft.profileReason == "This folder's profile cannot start a Codex session here. Choose a profile.")
        draft.selectProfile("work")
        #expect(draft.selectedProfileID == nil)
        draft.selectProfile("lab")
        #expect(draft.selectedProfileID == "lab")
        #expect(draft.profileReason == "Chosen by you")
        draft.harness = "claude"
        #expect(draft.selectedProfileID == "work")
        #expect(draft.profileReason == "From this folder's mapping")

        // An explicit default and an alternate profile both encode.
        draft.selectProfile("default")
        #expect(draft.profileReason == "Chosen by you")
        #expect(draft.createInProfile())
        let explicitDefault = try #require(log.creates.last)
        #expect(explicitDefault["profile"] as? String == "default")
        #expect(explicitDefault["harness"] as? String == "claude")
        #expect(explicitDefault["directory"] as? String == "/src/remi")
        store.receive(.createSessionResponse(try createReply(explicitDefault["id"] as! String, success: false,
            error: "Profile default is signed out.")), from: Self.studio, generation: studioGeneration)
        #expect(draft.profileCreateMessage == "Profile default is signed out.")
        draft.selectProfile("work")
        #expect(draft.createInProfile())
        #expect(log.creates.last?["profile"] as? String == "work")
        store.receive(.createSessionResponse(try createReply(log.creates.last?["id"] as! String, success: false,
            error: "Refused.")), from: Self.studio, generation: studioGeneration)

        // An edited path drops the choice at once; a missing default needs a deliberate choice.
        draft.repository = "/src/other"
        #expect(draft.profileLookup == .idle)
        #expect(draft.selectedProfileID == nil)
        #expect(!draft.canCreate)
        draft.commitDestination()
        let second = try #require(log.lookups.last)
        #expect(second["directory"] as? String == "/src/other")
        store.receive(.sessionProfiles(try lookupReply(second["id"] as! String, fixtureProfiles)),
            from: Self.studio, generation: studioGeneration)
        #expect(draft.selectedProfileID == nil)
        #expect(!draft.canCreate)
        #expect(draft.profileReason
            == "This folder's own profile does not accept sessions from your devices. Choose a profile.")
        draft.selectProfile("work")
        #expect(draft.canCreate)

        // Another machine starts over, on that machine's route.
        draft.machineID = laptopID
        #expect(draft.selectedProfileID == nil)
        guard case .loading(let ticket) = draft.profileLookup else {
            Issue.record("Expected a lookup on the new machine")
            return
        }
        #expect(ticket.route.endpoint == Self.laptop)
        #expect(ticket.directory == "/src/client")

        // Reopening starts fresh: nothing is remembered.
        let reopened = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredMachineID: studioID, preferredRepository: "/src/remi", store: store)
        #expect(reopened.selectedProfileID == nil)
        guard case .loading(let fresh) = reopened.profileLookup else {
            Issue.record("Expected a fresh lookup")
            return
        }
        #expect(fresh.requestID != first["id"] as? String)
    }

    @Test func staleProfileRepliesCannotChangeDraftOrStart() throws {
        let (store, log) = makeStore([Self.studio, Self.laptop])
        defer { store.stop() }
        let studioGeneration = try admit(store, Self.studio, capable: true)
        let laptopGeneration = try admit(store, Self.laptop, capable: true)
        let studioID = try #require(store.machine(withIdentifier: Self.studio.id)).id
        let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredMachineID: studioID, preferredRepository: "/src/a", store: store)
        let superseded = try #require(log.lookups.last?["id"] as? String)
        draft.repository = "/src/b"
        draft.commitDestination()
        let current = try #require(log.lookups.last?["id"] as? String)
        let offered = profiles([("default", "Default sign-in", ["claude"]), ("work", "Work", ["claude"])])

        // The overlapping, superseded reply changes nothing.
        store.receive(.sessionProfiles(try lookupReply(superseded, offered, default: ["id": "work", "source": "folder"])),
            from: Self.studio, generation: studioGeneration)
        guard case .loading(let ticket) = draft.profileLookup else {
            Issue.record("A superseded reply changed the draft")
            return
        }
        #expect(ticket.requestID == current)
        #expect(draft.selectedProfileID == nil)

        // The right request id from another machine is not an answer.
        store.receive(.sessionProfiles(try lookupReply(current, offered, default: ["id": "work", "source": "folder"])),
            from: Self.laptop, generation: laptopGeneration)
        #expect(draft.selectedProfileID == nil)
        #expect(!draft.canCreate)

        // A new admission of the same connection retires the lookup sent before it.
        try admit(store, Self.studio, capable: true)
        store.receive(.sessionProfiles(try lookupReply(current, offered, default: ["id": "work", "source": "folder"])),
            from: Self.studio, generation: studioGeneration)
        #expect(draft.profileLookup == .failed(directory: "/src/b", message: AccountProfileCopy.connectionClosed))
        #expect(draft.selectedProfileID == nil)
        #expect(!draft.canCreate)
        #expect(log.creates.isEmpty)

        // An explicit retry resolves again on the current admission.
        draft.retryProfileLookup()
        let retried = try #require(log.lookups.last?["id"] as? String)
        store.receive(.sessionProfiles(try lookupReply(retried, offered, default: ["id": "work", "source": "folder"])),
            from: Self.studio, generation: studioGeneration)
        #expect(draft.selectedProfileID == "work")

        // A superseded lookup that fails later cannot fail or clear the current one.
        draft.repository = "/src/c"
        draft.commitDestination()
        let older = try #require(log.lookups.last?["id"] as? String)
        try admit(store, Self.studio, capable: true)
        draft.repository = "/src/b"
        draft.commitDestination()
        let newer = try #require(log.lookups.last?["id"] as? String)
        store.receive(.sessionProfiles(try lookupReply(older, offered, default: ["id": "work", "source": "folder"])),
            from: Self.studio, generation: studioGeneration)
        guard case .loading(let waiting) = draft.profileLookup else {
            Issue.record("A superseded failure changed the current lookup: \(draft.profileLookup)")
            return
        }
        #expect(waiting.requestID == newer)
        store.receive(.sessionProfiles(try lookupReply(newer, offered, default: ["id": "work", "source": "folder"])),
            from: Self.studio, generation: studioGeneration)
        #expect(draft.selectedProfileID == "work")

        // One create in flight per sheet, carrying the model arguments and the workspace.
        draft.model = "opus"
        draft.createsWorktree = true
        draft.branch = "feature/profiles"
        draft.base = "develop"
        #expect(draft.createInProfile())
        #expect(!draft.createInProfile())
        #expect(log.creates.count == 1)
        let create = try #require(log.creates.last)
        let createID = try #require(create["id"] as? String)
        #expect(create["profile"] as? String == "work")
        #expect(create["directory"] as? String == "/src/b")
        #expect(create["args"] as? [String] == ["--model", "opus"])
        let workspace = try #require(create["workspace"] as? [String: Any])
        #expect(workspace["repository"] as? String == "/src/b")
        #expect((workspace["worktree"] as? [String: Any])?["branch"] as? String == "feature/profiles")
        #expect((workspace["worktree"] as? [String: Any])?["base"] as? String == "develop")

        // Another request id, or the right id from another machine, leaves it pending.
        store.receive(.createSessionResponse(try createReply("another-request", success: false, error: "Other")),
            from: Self.studio, generation: studioGeneration)
        store.receive(.createSessionResponse(try createReply(createID, success: true)),
            from: Self.laptop, generation: laptopGeneration)
        #expect(draft.isCreatingInProfile)
        #expect(!draft.profileCreated)
        store.clearLatestError()

        // The matching refusal keeps every edit and is shown in the sheet only, verbatim.
        let refusal = "Profile \"work\" is signed out on this machine.\nRun on the machine: remi profile login work\u{202E}"
        store.receive(.createSessionResponse(try createReply(createID, success: false, error: refusal)),
            from: Self.studio, generation: studioGeneration)
        #expect(!draft.isCreatingInProfile)
        #expect(draft.profileCreateMessage == refusal)
        #expect(RemiDisplayText.escape(refusal).contains("\\u202E"))
        #expect(store.latestOperationError == nil)
        #expect(draft.repository == "/src/b")
        #expect(draft.model == "opus")
        #expect(draft.createsWorktree && draft.branch == "feature/profiles" && draft.base == "develop")
        #expect(draft.selectedProfileID == "work")

        // A create lost with its connection is uncertain and is never sent again.
        #expect(draft.createInProfile())
        #expect(log.creates.count == 2)
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: studioGeneration)
        #expect(!draft.isCreatingInProfile)
        #expect(draft.profileCreateUncertain)
        #expect(draft.profileCreateMessage == AccountProfileCopy.uncertainCreate)
        #expect(log.creates.count == 2)
        #expect(!draft.canCreate, "The old route's choice is gone with its admission")

        // After the route is back, the choice resolves again; the matching success dismisses.
        try admit(store, Self.studio, capable: true)
        draft.profileRouteChanged()
        let again = try #require(log.lookups.last?["id"] as? String)
        #expect(again != retried)
        store.receive(.sessionProfiles(try lookupReply(again, offered, default: ["id": "work", "source": "folder"])),
            from: Self.studio, generation: studioGeneration)
        #expect(draft.createInProfile())
        #expect(log.creates.count == 3)
        let last = try #require(log.creates.last?["id"] as? String)
        store.receive(.createSessionResponse(try createReply(last, success: true,
            profile: ["id": "work", "label": "Work", "state": "current"])), from: Self.studio, generation: studioGeneration)
        #expect(draft.profileCreated)
        let key = MachineSessionKey(machineID: studioID, sessionID: "fixture-session-id")
        #expect(store.sessionProfileRecords[key] == SessionProfileRecord(
            profile: SessionProfileRef(id: "work", label: "Work", state: .current), source: .createResult))
        #expect(log.creates.count == 3)

        // A send that never reached the socket is reported as not sent, not as uncertain.
        let failing = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredMachineID: studioID, preferredRepository: "/src/c", store: store)
        let lookup = try #require(log.lookups.last?["id"] as? String)
        store.receive(.sessionProfiles(try lookupReply(lookup, offered, default: ["id": "work", "source": "folder"])),
            from: Self.studio, generation: studioGeneration)
        log.result = .notInvoked
        #expect(failing.createInProfile())
        #expect(failing.profileCreateMessage == AccountProfileCopy.notSent)
        #expect(!failing.profileCreateUncertain)
        #expect(!failing.isCreatingInProfile)
    }

    @Test func legacyCreatePreservesModelAndWorkspace() throws {
        let (store, log) = makeStore([Self.studio])
        defer { store.stop() }
        try admit(store, Self.studio, capable: false, extra: ["workspaces"])
        let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi", store: store)
        draft.model = "opus"
        draft.createsWorktree = true
        draft.branch = "feature/legacy"
        let submission = try #require(draft.submission)
        #expect(!draft.usesProfiles)
        #expect(submission.arguments == ["--model", "opus"])
        #expect(submission.workspace == WorkspaceRequest(repository: "/src/remi",
            worktree: WorktreeRequest(branch: "feature/legacy")))
        #expect(log.frames.isEmpty)
    }

    @Test func sessionProfilePresentationUsesCurrentMachineEvidence() throws {
        func badge(_ store: MachineStore, _ endpoint: MachineEndpoint, _ session: String) throws -> RemiSessionProfileBadge? {
            let machine = try #require(store.machine(withIdentifier: endpoint.id))
            return RemiSessionProfileBadge(evidence: store.sessionProfileEvidence(machineID: machine.id, sessionID: session))
        }

        // A machine without the capability shows no profile UI, whatever its list carries.
        do {
            let (store, _) = makeStore([Self.studio])
            defer { store.stop() }
            let generation = try admit(store, Self.studio, capable: false)
            store.receive(.sessions(try census("session_list_response_profile")), from: Self.studio, generation: generation)
            #expect(try badge(store, Self.studio, "fixture-session-id") == nil)
        }

        let (store, _) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true, authority: Self.authority)
        let machineID = try #require(store.machine(withIdentifier: Self.studio.id)).id

        // Default only: no row or tile badge, "Default sign-in" in the header.
        let plain = try census("session_list_response")
        let plainSession = try #require(plain.sessions.first?.sessionId)
        store.receive(.sessions(plain), from: Self.studio, generation: generation)
        let defaultOnly = try #require(try badge(store, Self.studio, plainSession))
        #expect(defaultOnly.rowText == nil)
        #expect(defaultOnly.headerText == "Default sign-in")
        #expect(defaultOnly.accessibilityLabel == "Profile Default sign-in")
        #expect(defaultOnly.changedNote == nil)

        // A refused lookup is no evidence, even if it lists another profile.
        var lookupID: String?
        lookupID = store.requestAccountProfiles(machineID: machineID, directory: nil) { _ in }?.requestID
        store.receive(.sessionProfiles(try lookupReply(try #require(lookupID),
            profiles([("work", "Work", ["claude"])]), refused: "directory_invalid")), from: Self.studio, generation: generation)
        #expect(try badge(store, Self.studio, plainSession)?.rowText == nil)
        // A successful one offering another profile is.
        lookupID = store.requestAccountProfiles(machineID: machineID, directory: nil) { _ in }?.requestID
        store.receive(.sessionProfiles(try lookupReply(try #require(lookupID),
            profiles([("default", "Default sign-in", ["claude"]), ("work", "Work", ["claude"])]))),
            from: Self.studio, generation: generation)
        #expect(try badge(store, Self.studio, plainSession)?.rowText == "Default sign-in")

        // Several profiles: labels, the changed note, removed, and the default row badge.
        store.receive(.sessions(try census("session_list_response_profile") { sessions in
            var bare = sessions[0]
            bare["sessionId"] = "default-session"
            bare.removeValue(forKey: "profile")
            sessions.append(bare)
            var odd = sessions[0]
            odd["sessionId"] = "odd"
            odd["profile"] = ["id": "odd", "label": "Wo\u{202E}rk\u{0007}\n", "state": "future_state"]
            sessions.append(odd)
        }), from: Self.studio, generation: generation)
        let work = try #require(try badge(store, Self.studio, "fixture-session-id"))
        #expect(work.rowText == "Work")
        #expect(work.headerText == "Work")
        #expect(work.accessibilityLabel == "Profile Work")
        #expect(work.changedNote == nil)
        let changed = try #require(try badge(store, Self.studio, "changed"))
        #expect(changed.rowText == "Work")
        #expect(changed.changedNote
            == "This profile's settings changed after the session started; the session keeps the settings it started with")
        let removed = try #require(try badge(store, Self.studio, "removed"))
        #expect(removed.rowText == "Old (removed)")
        #expect(removed.accessibilityLabel == "Profile Old, removed")
        let defaultRow = try #require(try badge(store, Self.studio, "default-session"))
        #expect(defaultRow.rowText == "Default sign-in")
        #expect(defaultRow.accessibilityLabel == "Profile Default sign-in")
        // An unknown state claims nothing; bidirectional and control characters are escaped.
        let odd = try #require(try badge(store, Self.studio, "odd"))
        #expect(odd.rowText == "Wo\\u202Erk\\u0007\\u000A")
        #expect(odd.accessibilityLabel == "Profile Wo\\u202Erk\\u0007\\u000A")
        #expect(odd.changedNote == nil)

        // The summary carries the badge into rows and tiles, and VoiceOver reads it once.
        let summary = RemiSessionSummary(id: "fixture-session-id", machineID: machineID, machineName: "Studio",
            name: "fixture-project", harness: "claude", project: "fixture-project", status: .idle, profileBadge: work)
        let row = PhoneDrawerSessionPresentation(session: summary, now: .now, locale: Locale(identifier: "en_US"))
        #expect(row.subtitle.contains("Work"))
        #expect(row.accessibilityLabel.components(separatedBy: "Profile Work").count == 2)
        let quiet = RemiSessionSummary(id: plainSession, machineID: machineID, machineName: "Studio",
            name: "fixture-project", harness: "claude", project: "fixture-project", status: .idle, profileBadge: defaultOnly)
        let quietRow = PhoneDrawerSessionPresentation(session: quiet, now: .now, locale: Locale(identifier: "en_US"))
        #expect(!quietRow.subtitle.contains("Default sign-in"))
        #expect(!quietRow.accessibilityLabel.contains("Profile"))

        // A late attach ref cannot override the census; an unlisted session takes it until one does.
        let ports = try census("session_list_response") { $0 = [] }
        let withChild = try JSONDecoder().decode(SessionListResponse.self, from: FixtureConformanceTests.edited(
            "session_list_response", ["sessions": [], "daemonPorts": [28101]]))
        _ = ports
        store.receive(.sessions(withChild), from: Self.studio, generation: generation)
        let child = try #require(store.connectionGenerations.keys.first { $0.port == 28101 })
        let childGeneration = try #require(store.connectionGenerations[child])
        func childHello(_ session: String, label: String) throws -> HelloAckMessage {
            try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.edited("hello_ack_profile", [
                "sessionId": session, "profile": ["id": "late", "label": label],
                "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: Self.authority),
                            "name": "Unit Mac", "platform": "darwin", "remiVersion": "0.9.1",
                            "harnesses": ["claude"], "capabilities": []]]))
        }
        store.receive(.hello(try childHello("fixture-session-id", label: "Late"), authorityPublicKey: Self.authority),
            from: child, generation: childGeneration)
        #expect(try badge(store, Self.studio, "fixture-session-id")?.rowText == "Work")
        store.receive(.hello(try childHello("unlisted", label: "Attached"), authorityPublicKey: Self.authority),
            from: child, generation: childGeneration)
        #expect(try badge(store, Self.studio, "unlisted")?.rowText == "Attached")

        // A newer census that lists a session without a ref clears its older label.
        store.receive(.sessions(try census("session_list_response_profile") { sessions in
            sessions[0].removeValue(forKey: "profile")
        }), from: Self.studio, generation: generation)
        let cleared = try #require(try badge(store, Self.studio, "fixture-session-id"))
        #expect(cleared.headerText == "Default sign-in")
        #expect(cleared.rowText == "Default sign-in")
    }
}
#endif
