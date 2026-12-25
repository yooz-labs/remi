import Foundation
import Network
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

    fileprivate func census(_ name: String, edits: (inout [[String: Any]]) -> Void = { _ in }) throws -> SessionListResponse {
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
            profile: SessionProfileRef(id: "work", label: "Work", state: .current), source: .createResult,
            origin: Self.studio))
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
        #expect(row.profileLine == "Work")
        #expect(!row.subtitle.contains("Work"))
        #expect(row.accessibilityLabel.components(separatedBy: "Profile Work").count == 2)
        let quiet = RemiSessionSummary(id: plainSession, machineID: machineID, machineName: "Studio",
            name: "fixture-project", harness: "claude", project: "fixture-project", status: .idle, profileBadge: defaultOnly)
        let quietRow = PhoneDrawerSessionPresentation(session: quiet, now: .now, locale: Locale(identifier: "en_US"))
        #expect(quietRow.profileLine == nil)
        #expect(!quietRow.subtitle.contains("Default sign-in"))
        #expect(!quietRow.accessibilityLabel.contains("Profile"))

        // A late attach ref cannot override the census; an unlisted session takes it until one does.
        // The same daemon still lists its sessions, and now names a session daemon on 28101.
        let withChild = try census("session_list_response_profile").withPorts([28101])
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

    // MARK: Fix round 1

    /// Polls a main-actor condition for up to `limit`.
    private func eventually(_ limit: Duration = .seconds(5), _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: limit)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
    }

    /// A store connected to an owned loopback peer, so timers run against a real admitted socket.
    private func peerStore(_ peer: OwnedProfilePeer) async throws -> (MachineStore, MachineEndpoint, String) {
        let port = try await peer.waitForPort()
        #expect(!(18765...18769).contains(Int(port)))
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: Int(port))
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "owned", clientId: "owned")
        store.start()
        try await eventually(.seconds(10)) { store.accountProfileSupport(machineID: endpoint.id).route != nil }
        let machineID = try #require(store.machines.first?.id)
        try #require(store.accountProfileSupport(machineID: machineID).route != nil)
        return (store, endpoint, machineID)
    }

    private static var capableHello: Data {
        get throws {
            try FixtureConformanceTests.edited("hello_ack_profile",
                ["capabilities": ["session_profiles"], "profile": nil, "sessionId": nil])
        }
    }

    @Test func profileWaitsEndBoundedAndLateRepliesStayQuiet() async throws {
        #expect(MachineStore(endpoints: [], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
            .profileCreateTimeout == .seconds(90), "Longer than the hub's 60-second git deadline")
        let peer = try OwnedProfilePeer(hello: try Self.capableHello)
        peer.answersLookups = false
        peer.start()
        defer { peer.stop() }
        let (store, endpoint, machineID) = try await peerStore(peer)
        defer { store.stop() }
        store.profileLookupTimeout = .milliseconds(20)
        store.profileCreateTimeout = .milliseconds(20)
        let generation = try #require(store.connectionGenerations[endpoint])
        let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi", store: store)

        // The lookup ends at its bound; Retry asks again.
        try await eventually { if case .failed = draft.profileLookup { return true }; return false }
        #expect(draft.profileLookup == .failed(directory: "/src/remi", message: AccountProfileCopy.lookupTimedOut))
        #expect(!draft.canCreate)
        peer.answersLookups = true
        store.profileLookupTimeout = .seconds(5)
        draft.retryProfileLookup()
        try await eventually { draft.selectedProfileID != nil }
        #expect(draft.selectedProfileID == "default")
        #expect(peer.counts().lookups == 2)

        // The create ends uncertain at its bound, is not sent again, and Create waits for the person.
        #expect(draft.createInProfile())
        try await eventually { draft.profileCreateUncertain }
        #expect(draft.profileCreateMessage == AccountProfileCopy.uncertainCreate)
        #expect(!draft.isCreatingInProfile)
        #expect(!draft.canCreate)
        try await Task.sleep(for: .milliseconds(100))
        #expect(peer.counts().creates == 1)
        let first = try #require(peer.lastCreateID())

        // A late success for it is attributed to that create: no second success, no banner.
        store.receive(.createSessionResponse(try createReply(first, success: true,
            profile: ["id": "work", "label": "Work", "state": "current"])), from: endpoint, generation: generation)
        #expect(!draft.profileCreated)
        #expect(draft.profileCreateUncertain)
        #expect(store.latestOperationError == nil)
        let key = MachineSessionKey(machineID: machineID, sessionID: "fixture-session-id")
        #expect(store.sessionProfileRecords[key]?.profile?.id == "work")

        // Acknowledging the prompt offers Create again; a late refusal of the next one stays quiet.
        draft.acknowledgeUncertainCreate()
        #expect(draft.canCreate)
        #expect(draft.createInProfile())
        try await eventually { draft.profileCreateUncertain }
        try await eventually { peer.counts().creates == 2 }
        let second = try #require(peer.lastCreateID())
        #expect(second != first)
        store.receive(.createSessionResponse(try createReply(second, success: false, error: "Late refusal")),
            from: endpoint, generation: generation)
        #expect(store.latestOperationError == nil)
        #expect(draft.profileCreateMessage == AccountProfileCopy.uncertainCreate)
        try await Task.sleep(for: .milliseconds(100))
        #expect(peer.counts().creates == 2)
    }

    @Test(arguments: ["directory_invalid", "profiles_invalid", "future_refusal"])
    func refusedLookupKeepsCreateBlocked(_ code: String) throws {
        let (store, log) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true)
        let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi", store: store)
        let lookup = try #require(log.lookups.last?["id"] as? String)
        store.receive(.sessionProfiles(try lookupReply(lookup, profiles([("work", "Work", ["claude"])]),
            default: ["id": "work", "source": "folder"], refused: code)), from: Self.studio, generation: generation)
        let text = switch code {
        case "directory_invalid": "That folder is not a valid directory on this machine."
        case "profiles_invalid": "This machine's profile settings have an error. Run remi profile ls on the machine."
        default: "The machine refused this request."
        }
        #expect(draft.profileBlocker == text)
        #expect(draft.profileReason == text)
        #expect(draft.selectedProfileID == nil)
        // Even a profile picked by hand cannot start while the lookup refuses.
        draft.selectProfile("work")
        #expect(!draft.canCreate)
        #expect(!draft.createInProfile())
        #expect(log.creates.isEmpty)
    }

    @Test func routeChangesMidSheetNeverSendTheOldChoice() throws {
        let (store, log) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true)
        let offered = profiles([("default", "Default sign-in", ["claude"]), ("work", "Work", ["claude"])])
        func readyDraft() throws -> NewSessionDraft {
            let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
                preferredRepository: "/src/remi", store: store)
            let id = try #require(log.lookups.last?["id"] as? String)
            store.receive(.sessionProfiles(try lookupReply(id, offered, default: ["id": "work", "source": "folder"])),
                from: Self.studio, generation: generation)
            #expect(draft.canCreate)
            return draft
        }

        // A new admission of the same capable route: the store refuses the old route, nothing is
        // sent, the sheet says why and resolves again.
        let draft = try readyDraft()
        let lookups = log.lookups.count
        try admit(store, Self.studio, capable: true)
        #expect(!draft.createInProfile())
        #expect(draft.profileCreateMessage == AccountProfileCopy.routeChanged)
        #expect(log.creates.isEmpty)
        #expect(log.lookups.count == lookups + 1)

        // A legacy hello admitted mid-sheet: no create, the choice is dropped, never a legacy create.
        let legacy = try readyDraft()
        try admit(store, Self.studio, capable: false)
        #expect(!legacy.createInProfile())
        #expect(!legacy.canCreate)
        legacy.profileRouteChanged()
        #expect(legacy.selectedProfileID == nil)
        #expect(legacy.usesProfiles)
        #expect(legacy.profileBlocker?.contains("cannot list profiles and start a session in a chosen profile") == true)
        #expect(log.creates.isEmpty)
    }

    @Test func pickerNeedsAnAdmittedCapableRouteWhileBadgesKeepTheLastCensus() throws {
        let (store, log) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true)
        store.receive(.sessions(try census("session_list_response_profile")), from: Self.studio, generation: generation)
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
        let machine = try #require(store.machines.first)
        #expect(machine.status != .connected)
        #expect(store.accountProfileSupport(machineID: machine.id) == .unavailable)
        let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi", store: store)
        #expect(!draft.usesProfiles)
        #expect(log.lookups.isEmpty)
        let badge = RemiSessionProfileBadge(evidence: store.sessionProfileEvidence(machineID: machine.id,
            sessionID: "fixture-session-id"))
        #expect(badge?.rowText == "Work")
    }

    @Test func uncertainCreateIdsAreBoundedOldestFirst() throws {
        let (store, log) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true)
        store.uncertainProfileCreateLimit = 2
        let machineID = try #require(store.machines.first?.id)
        let submission = NewSessionDraft.Submission(endpoint: Self.studio, directory: "/src/remi", harness: "claude",
            arguments: [], workspace: nil)
        // Each send fails after reaching the socket, so each create ends uncertain at once.
        log.result = .uncertain
        var ids: [String] = []
        for _ in 0..<3 {
            let route = try #require(store.accountProfileSupport(machineID: machineID).route)
            ids.append(try #require(store.createSessionInProfile(submission, profileID: "default", route: route) { _ in }))
        }
        #expect(store.uncertainProfileCreates.count == 2)
        #expect(store.uncertainProfileCreates[ids[0]] == nil)

        // The newest late reply is still attributed to its create: no banner.
        store.receive(.createSessionResponse(try createReply(ids[2], success: false, error: "Late newest")),
            from: Self.studio, generation: generation)
        #expect(store.latestOperationError == nil)
        // The oldest was forgotten, so its late reply is an ordinary one again.
        store.receive(.createSessionResponse(try createReply(ids[0], success: false, error: "Late oldest")),
            from: Self.studio, generation: generation)
        #expect(store.latestOperationError == "Could not create session: Late oldest")
    }

    @Test func reopenedSheetStaysBlockedAfterAnUncertainCreate() throws {
        let (store, log) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true)
        let offered = profiles([("default", "Default sign-in", ["claude"]), ("work", "Work", ["claude"])])
        func openReady() throws -> NewSessionDraft {
            let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
                preferredRepository: "/src/remi", store: store)
            let id = try #require(log.lookups.last?["id"] as? String)
            store.receive(.sessionProfiles(try lookupReply(id, offered, default: ["id": "work", "source": "folder"])),
                from: Self.studio, generation: generation)
            #expect(draft.selectedProfileID == "work")
            return draft
        }
        let first = try openReady()
        log.result = .uncertain
        #expect(first.createInProfile())
        #expect(first.profileCreateUncertain)
        first.closeProfileFlow()
        log.result = .handedOff

        // The person dismissed the sheet and opens it again: still blocked, with the same prompt.
        let reopened = try openReady()
        #expect(reopened.profileCreateUncertain)
        #expect(!reopened.canCreate)
        #expect(reopened.profileBlocker == AccountProfileCopy.uncertainCreate)
        #expect(!reopened.createInProfile())
        #expect(log.creates.count == 1)

        // The acknowledgment unblocks this and any later sheet on the machine.
        reopened.acknowledgeUncertainCreate()
        #expect(reopened.canCreate)
        #expect(try !openReady().profileCreateUncertain)

        // A new admission also clears it, and removing the machine forgets it.
        log.result = .uncertain
        #expect(reopened.createInProfile())
        log.result = .handedOff
        #expect(try openReady().profileCreateUncertain)
        log.result = .uncertain
        try admit(store, Self.studio, capable: true)
        let machineID = try #require(store.machines.first?.id)
        #expect(!store.profileCreateIsUncertain(machineID: machineID))
        let route = try #require(store.accountProfileSupport(machineID: machineID).route)
        let submission = NewSessionDraft.Submission(endpoint: Self.studio, directory: "/src/remi", harness: "claude",
            arguments: [], workspace: nil)
        _ = store.createSessionInProfile(submission, profileID: "default", route: route) { _ in }
        #expect(store.profileCreateIsUncertain(machineID: machineID))
        #expect(store.removeMachine(Self.studio))
        #expect(store.uncertainProfileCreateMachines.isEmpty)
        #expect(store.uncertainProfileCreates.isEmpty)
    }

    /// The frame shapes the J10 fixture hub sent (probe of 127.0.0.1:18791 to 18793 on 42747e67,
    /// sanitized: ids and host replaced): the hub's hello lists the capability and no session, its
    /// list has no sessions and names the daemons; each session daemon's hello and its own list
    /// carry that session's profile.
    @Test func hubModeBadgesComeFromEachSessionDaemon() throws {
        let (store, log) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true, extra: ["workspaces", "notifications"],
            authority: Self.authority)
        let machine = try #require(store.machines.first)
        let workSession = "00000000-0000-4000-8000-0000000000a1"
        let clientSession = "00000000-0000-4000-8000-0000000000b2"
        let longLabel = "Client engagement with a deliberately long profile label"
        func hubList() throws -> SessionListResponse {
            try JSONDecoder().decode(SessionListResponse.self, from: FixtureConformanceTests.edited(
                "session_list_response", ["sessions": [], "daemonPorts": [28102, 28101]]))
        }
        func ownList(_ session: String, profile: [String: Any], others: [Int]) throws -> SessionListResponse {
            try census("session_list_response_profile") { sessions in
                var own = sessions[0]
                own["sessionId"] = session
                own["profile"] = profile
                sessions = [own]
            }.withPorts(others)
        }
        func childHello(_ session: String, profile: [String: Any]) throws -> HelloAckMessage {
            try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.edited("hello_ack_profile", [
                "sessionId": session, "profile": profile,
                "capabilities": ["workspaces", "session_profiles", "image_staging", "image_insertion", "chat_acceptance"],
                "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: Self.authority),
                            "name": "Unit Mac", "platform": "darwin", "remiVersion": "0.9.2",
                            "harnesses": ["claude"], "capabilities": []]]))
        }
        let work: [String: Any] = ["id": "work", "label": "Work", "state": "current"]
        let client: [String: Any] = ["id": "client", "label": longLabel, "state": "current"]

        // A create in Work answers with the child's port; the hub's census then lists nothing.
        let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredRepository: "/src/work-app", store: store)
        let lookup = try #require(log.lookups.last?["id"] as? String)
        store.receive(.sessionProfiles(try lookupReply(lookup,
            profiles([("default", "Default sign-in", ["claude"]), ("work", "Work", ["claude"])]),
            default: ["id": "work", "source": "folder"])), from: Self.studio, generation: generation)
        #expect(draft.createInProfile())
        let create = try #require(log.creates.last?["id"] as? String)
        let created = try JSONDecoder().decode(CreateSessionResponseMessage.self, from: FixtureConformanceTests.edited(
            "create_session_response_profile",
            ["requestId": create, "sessionId": workSession, "port": 28101, "profile": work]))
        store.receive(.createSessionResponse(created), from: Self.studio, generation: generation)
        #expect(draft.profileCreated)
        store.receive(.sessions(try hubList()), from: Self.studio, generation: generation)
        func badge(_ session: String) -> RemiSessionProfileBadge? {
            RemiSessionProfileBadge(evidence: store.sessionProfileEvidence(machineID: machine.id, sessionID: session))
        }
        #expect(badge(workSession)?.headerText == "Work", "The hub's empty census must not erase the create result")

        // Each session daemon's own hello and list carry its session's profile.
        for (port, session, profile) in [(28101, workSession, work), (28102, clientSession, client)] {
            let child = try #require(store.connectionGenerations.keys.first { $0.port == port })
            let childGeneration = try #require(store.connectionGenerations[child])
            store.receive(.hello(try childHello(session, profile: profile), authorityPublicKey: Self.authority),
                from: child, generation: childGeneration)
            store.receive(.sessions(try ownList(session, profile: profile, others: [port == 28101 ? 28102 : 28101])),
                from: child, generation: childGeneration)
        }
        // A later hub census still lists nothing and changes nothing.
        store.receive(.sessions(try hubList()), from: Self.studio, generation: generation)
        let workBadge = try #require(badge(workSession))
        #expect(workBadge.rowText == "Work")
        #expect(workBadge.headerText == "Work")
        let clientBadge = try #require(badge(clientSession))
        #expect(clientBadge.rowText == longLabel)
        #expect(clientBadge.headerText == longLabel)
        #expect(clientBadge.accessibilityLabel == "Profile " + longLabel)
        let key = MachineSessionKey(machineID: machine.id, sessionID: clientSession)
        #expect(store.sessionProfileRecords[key]?.source == .census)

        // The sidebar row gives the label its own line rather than cutting it into the subtitle.
        let summary = RemiSessionSummary(id: clientSession, machineID: machine.id, machineName: "Studio",
            name: "scratch", harness: "claude", project: "scratch", status: .idle, profileBadge: clientBadge)
        let row = PhoneDrawerSessionPresentation(session: summary, now: .now, locale: Locale(identifier: "en_US"))
        #expect(row.profileLine == longLabel)
        #expect(!row.subtitle.contains("Client"))
    }

    /// Hub-mode frame shapes as in `hubModeBadgesComeFromEachSessionDaemon`.
    @MainActor private struct HubShapes {
        let test: AccountProfileFlowTests
        func hubList(_ ports: [Int]) throws -> SessionListResponse {
            try JSONDecoder().decode(SessionListResponse.self, from: FixtureConformanceTests.edited(
                "session_list_response", ["sessions": [], "daemonPorts": ports]))
        }
        func ownList(_ sessions: [(String, [String: Any])], others: [Int]) throws -> SessionListResponse {
            try test.census("session_list_response_profile") { all in
                let template = all[0]
                all = sessions.map { session in
                    var own = template
                    own["sessionId"] = session.0
                    own["profile"] = session.1
                    return own
                }
            }.withPorts(others)
        }
        func childHello(_ session: String, profile: [String: Any]) throws -> HelloAckMessage {
            try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.edited("hello_ack_profile", [
                "sessionId": session, "profile": profile,
                "capabilities": ["workspaces", "session_profiles", "image_staging", "image_insertion", "chat_acceptance"],
                "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: AccountProfileFlowTests.authority),
                            "name": "Unit Mac", "platform": "darwin", "remiVersion": "0.9.2",
                            "harnesses": ["claude"], "capabilities": []]]))
        }
        /// Admits the session daemon on `port` with its hello and its own list.
        func attach(_ store: MachineStore, port: Int, session: String, profile: [String: Any]) throws -> (MachineEndpoint, UUID) {
            let child = try #require(store.connectionGenerations.keys.first { $0.port == port })
            let generation = try #require(store.connectionGenerations[child])
            store.receive(.hello(try childHello(session, profile: profile), authorityPublicKey: AccountProfileFlowTests.authority),
                from: child, generation: generation)
            store.receive(.sessions(try ownList([(session, profile)], others: [])), from: child, generation: generation)
            return (child, generation)
        }
    }

    @Test func goneSessionDaemonTakesItsProfileEvidence() throws {
        let shapes = HubShapes(test: self)
        let work: [String: Any] = ["id": "work", "label": "Work", "state": "current"]
        let client: [String: Any] = ["id": "client", "label": "Client", "state": "current"]
        let lab: [String: Any] = ["id": "lab", "label": "Lab", "state": "current"]
        let workSession = "00000000-0000-4000-8000-0000000000a1"
        func record(_ store: MachineStore, _ session: String) throws -> SessionProfileRecord? {
            store.sessionProfileRecords[MachineSessionKey(machineID: try #require(store.machines.first).id, sessionID: session)]
        }

        // Create in Work; the hub then stops naming the Work daemon.
        do {
            let (store, log) = makeStore([Self.studio])
            defer { store.stop() }
            let generation = try admit(store, Self.studio, capable: true, authority: Self.authority)
            let machineID = try #require(store.machines.first?.id)
            let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
                preferredRepository: "/src/work-app", store: store)
            store.receive(.sessionProfiles(try lookupReply(try #require(log.lookups.last?["id"] as? String),
                profiles([("default", "Default sign-in", ["claude"]), ("work", "Work", ["claude"])]),
                default: ["id": "work", "source": "folder"])), from: Self.studio, generation: generation)
            #expect(draft.createInProfile())
            store.receive(.createSessionResponse(try JSONDecoder().decode(CreateSessionResponseMessage.self,
                from: FixtureConformanceTests.edited("create_session_response_profile", [
                    "requestId": try #require(log.creates.last?["id"] as? String), "sessionId": workSession,
                    "port": 28101, "profile": work]))), from: Self.studio, generation: generation)
            store.receive(.sessions(try shapes.hubList([28101])), from: Self.studio, generation: generation)
            _ = try shapes.attach(store, port: 28101, session: workSession, profile: work)
            #expect(try record(store, workSession)?.profile?.id == "work")
            store.receive(.sessions(try shapes.hubList([])), from: Self.studio, generation: generation)
            #expect(try record(store, workSession) == nil)
            let evidence = store.sessionProfileEvidence(machineID: machineID, sessionID: workSession)
            #expect(evidence.profile == nil)
            #expect(RemiSessionProfileBadge(evidence: evidence)?.headerText == "Default sign-in")
        }

        // Three session daemons: one session's row is removed, one daemon's own list stops naming
        // its session, one daemon's socket ends. With no lookup evidence, sharing clears too.
        do {
            let (store, _) = makeStore([Self.studio])
            defer { store.stop() }
            let generation = try admit(store, Self.studio, capable: true, authority: Self.authority)
            let machine = try #require(store.machines.first)
            store.receive(.sessions(try shapes.hubList([28101, 28102, 28103])), from: Self.studio, generation: generation)
            let (workChild, workGeneration) = try shapes.attach(store, port: 28101, session: "work-s", profile: work)
            _ = try shapes.attach(store, port: 28102, session: "client-s", profile: client)
            let (labChild, labGeneration) = try shapes.attach(store, port: 28103, session: "lab-s", profile: lab)
            #expect(store.sharesNondefaultProfile(machine))

            store.terminateSession(machineID: machine.id, sessionId: "client-s")
            let kill = try #require(store.sessionByKillRequest.first { $0.value.sessionID == "client-s" }?.key)
            store.receive(.killSessionResponse(try JSONDecoder().decode(KillSessionResponseMessage.self,
                from: JSONSerialization.data(withJSONObject: ["type": "kill_session_response", "id": "k",
                    "timestamp": "2026-12-02T00:00:00.000Z", "success": true, "requestId": kill]))),
                from: Self.studio, generation: generation)
            #expect(try record(store, "client-s") == nil)

            store.receive(.sessions(try shapes.ownList([], others: [])), from: workChild, generation: workGeneration)
            #expect(try record(store, "work-s") == nil)

            store.receive(.retrying(attempt: 1, delaySeconds: 1), from: labChild, generation: labGeneration)
            #expect(try record(store, "lab-s") == nil)
            #expect(!store.sharesNondefaultProfile(try #require(store.machines.first)))
        }

        // An offline machine keeps its last census: its daemons' sockets end with it.
        do {
            let (store, _) = makeStore([Self.studio])
            defer { store.stop() }
            let generation = try admit(store, Self.studio, capable: true, authority: Self.authority)
            store.receive(.sessions(try shapes.hubList([28101])), from: Self.studio, generation: generation)
            let (child, childGeneration) = try shapes.attach(store, port: 28101, session: "work-s", profile: work)
            store.receive(.retrying(attempt: 1, delaySeconds: 1), from: Self.studio, generation: generation)
            store.receive(.retrying(attempt: 1, delaySeconds: 1), from: child, generation: childGeneration)
            #expect(try record(store, "work-s")?.profile?.id == "work")
        }
    }

    @Test func createResultIsAnchoredAndAnnouncedEachTime() throws {
        let (store, log) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true)
        let draft = NewSessionDraft(machines: store.machines, recentRepositoriesByMachine: [:],
            preferredRepository: "/src/remi", store: store)
        store.receive(.sessionProfiles(try lookupReply(try #require(log.lookups.last?["id"] as? String),
            profiles([("default", "Default sign-in", ["claude"]), ("work", "Work", ["claude"])]),
            default: ["id": "work", "source": "folder"])), from: Self.studio, generation: generation)
        #expect(RemiProfileCreateResultPresentation(draft: draft) == nil)

        // The refusal the J10 iPhone run saw below the fold, now a result the sheet brings into view.
        let refusal = "The session's profile could not start: Work is signed out.\u{202E}"
        for attempt in 1...2 {
            #expect(draft.createInProfile())
            store.receive(.createSessionResponse(try createReply(try #require(log.creates.last?["id"] as? String),
                success: false, error: refusal)), from: Self.studio, generation: generation)
            let result = try #require(RemiProfileCreateResultPresentation(draft: draft))
            // Each result, the same text included, is a new revision: scrolled to and announced again.
            #expect(result.revision == attempt)
            #expect(result.text == RemiDisplayText.escape(refusal))
            #expect(result.announcement == "Create result: " + RemiDisplayText.escape(refusal))
            #expect(!result.isUncertain)
        }
        #expect(RemiProfileCreateResultPresentation.anchorID == "remi-profile-create-result")

        // A send that never reached the socket is a result too.
        log.result = .notInvoked
        #expect(draft.createInProfile())
        #expect(RemiProfileCreateResultPresentation(draft: draft)?.revision == 3)
        #expect(RemiProfileCreateResultPresentation(draft: draft)?.text == AccountProfileCopy.notSent)
    }

    @Test func profileEvidenceFollowsCensusAndAdmission() throws {
        let (store, _) = makeStore([Self.studio])
        defer { store.stop() }
        let generation = try admit(store, Self.studio, capable: true)
        let machine = try #require(store.machines.first)
        let index = try #require(store.machines.firstIndex { $0.id == machine.id })
        func shares() throws -> Bool { store.sharesNondefaultProfile(try #require(store.machines.first)) }

        // A lookup's evidence stays for the admission, even after a default-only lookup.
        for offered in [profiles([("default", "Default sign-in", ["claude"]), ("work", "Work", ["claude"])]),
                        profiles([("default", "Default sign-in", ["claude"])])] {
            let id = try #require(store.requestAccountProfiles(machineID: machine.id, directory: nil) { _ in }?.requestID)
            store.receive(.sessionProfiles(try lookupReply(id, offered)), from: Self.studio, generation: generation)
            #expect(try shares())
        }

        // A census drops a provisional record for a session it no longer lists.
        store.noteSessionProfile(SessionProfileRef(id: "work", label: "Work"), machineIndex: index,
            sessionID: "gone", source: .createResult, origin: Self.studio)
        let gone = MachineSessionKey(machineID: machine.id, sessionID: "gone")
        #expect(store.sessionProfileRecords[gone] != nil)
        store.receive(.sessions(try census("session_list_response_profile")), from: Self.studio, generation: generation)
        #expect(store.sessionProfileRecords[gone] == nil)
        let listed = MachineSessionKey(machineID: machine.id, sessionID: "fixture-session-id")
        #expect(store.sessionProfileRecords[listed]?.profile?.id == "work")

        // A new admission starts from no evidence.
        try admit(store, Self.studio, capable: true)
        #expect(store.sessionProfileRecords.isEmpty)
        #expect(try !shares())

        // Removing the machine removes its records.
        store.receive(.sessions(try census("session_list_response_profile")), from: Self.studio, generation: generation)
        #expect(!store.sessionProfileRecords.isEmpty)
        #expect(store.removeMachine(Self.studio))
        #expect(store.sessionProfileRecords.isEmpty)
        #expect(store.accountProfileSharing.isEmpty)
    }

    @Test func realConnectionCarriesProfileFramesOnTheAdmittedSocket() async throws {
        let peer = try OwnedProfilePeer(hello: try Self.capableHello)
        peer.start()
        defer { peer.stop() }
        let (store, endpoint, machineID) = try await peerStore(peer)
        defer { store.stop() }
        store.profileCreateTimeout = .milliseconds(200)

        // An inbound session_profiles_response reaches the store as `.sessionProfiles`.
        var outcome: AccountProfileLookupOutcome?
        let ticket = try #require(store.requestAccountProfiles(machineID: machineID, directory: "/src/remi") { outcome = $0 })
        try await eventually(.seconds(10)) { outcome != nil }
        guard case .response(let response)? = outcome else {
            Issue.record("No lookup answer: \(String(describing: outcome))")
            return
        }
        #expect(response.requestId == ticket.requestID)
        #expect(peer.counts().lookups == 1)

        let connection = try #require(store.connections[endpoint])
        let origin = try #require(await connection.chatOrigin())
        let create = CreateSessionRequestMessage(id: UUID().uuidString.lowercased(), timestamp: Date().ISO8601Format(),
            directory: "/src/remi", harness: "claude", profile: "default")

        // A socket that is not the admitted one sends nothing.
        #expect(await connection.sendOnce(create, origin: UUID()) == .notInvoked)
        try await Task.sleep(for: .milliseconds(100))
        #expect(peer.counts().creates == 0)

        // A throw after the socket was called is uncertain; the frame did reach the peer.
        await connection.ownedSetChatSendReturn { throw CancellationError() }
        #expect(await connection.sendOnce(create, origin: origin) == .uncertain)
        await connection.ownedSetChatSendReturn(nil)
        try await eventually { peer.counts().creates == 1 }
        #expect(peer.counts().creates == 1)

        // Through the store: a profile create the peer never answers ends uncertain, sent once.
        var created: AccountProfileCreateOutcome?
        let submission = NewSessionDraft.Submission(endpoint: endpoint, directory: "/src/remi", harness: "claude",
            arguments: [], workspace: nil)
        let route = try #require(store.accountProfileSupport(machineID: machineID).route)
        #expect(store.createSessionInProfile(submission, profileID: "default", route: route) { created = $0 } != nil)
        try await eventually { created != nil }
        #expect(created == .uncertain)
        try await Task.sleep(for: .milliseconds(100))
        #expect(peer.counts().creates == 2)
    }
}

private extension SessionListResponse {
    /// The same list with other daemons' ports, as a session daemon's own list names them.
    func withPorts(_ ports: [Int]) throws -> SessionListResponse {
        let object: [String: Any] = ["type": type, "id": id, "timestamp": timestamp, "requestId": requestId,
            "daemonPorts": ports,
            "sessions": try sessions.map { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) }]
        return try JSONDecoder().decode(SessionListResponse.self, from: JSONSerialization.data(withJSONObject: object))
    }
}

/// A loopback WebSocket peer for the profile frames: it answers Hello with a capable
/// `hello_ack`, a session list with no sessions, and each lookup with the golden reply. It
/// never answers a create, so the client's own bound decides.
final class OwnedProfilePeer: @unchecked Sendable {
    private let queue = DispatchQueue(label: "owned-profile-peer")
    private let listener: NWListener
    private let hello: Data
    private let afterHello: [Data]
    private let lock = NSLock()
    private var port: UInt16?
    private var connections: [NWConnection] = []
    private var lookups = 0
    private var creates = 0
    private var createID: String?
    private var answering = true
    /// Whether lookups are answered; off to let the client's own bound end one.
    var answersLookups: Bool {
        get { lock.lock(); defer { lock.unlock() }; return answering }
        set { lock.lock(); answering = newValue; lock.unlock() }
    }

    func lastCreateID() -> String? {
        lock.lock(); defer { lock.unlock() }
        return createID
    }

    init(hello: Data, afterHello: [Data] = []) throws {
        self.hello = hello
        self.afterHello = afterHello
        let websocket = NWProtocolWebSocket.Options()
        websocket.setClientRequestHandler(queue) { _, _ in NWProtocolWebSocket.Response(status: .accept, subprotocol: nil) }
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        parameters.defaultProtocolStack.applicationProtocols.insert(websocket, at: 0)
        listener = try NWListener(using: parameters)
    }

    private func currentPort() -> UInt16? {
        lock.lock(); defer { lock.unlock() }
        return port
    }

    func counts() -> (lookups: Int, creates: Int) {
        lock.lock(); defer { lock.unlock() }
        return (lookups, creates)
    }

    func start() {
        listener.stateUpdateHandler = { [weak self] state in
            guard let self, case .ready = state else { return }
            self.lock.lock(); self.port = self.listener.port?.rawValue; self.lock.unlock()
        }
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { connection.cancel(); return }
            self.lock.lock(); self.connections.append(connection); self.lock.unlock()
            connection.start(queue: self.queue)
            self.receive(on: connection)
        }
        listener.start(queue: queue)
    }

    func waitForPort() async throws -> UInt16 {
        let deadline = ContinuousClock.now.advanced(by: .seconds(30))
        while ContinuousClock.now < deadline {
            if let port = currentPort() { return port }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw CancellationError()
    }

    func stop() {
        listener.cancel()
        lock.lock(); let open = connections; connections = []; lock.unlock()
        for connection in open { connection.cancel() }
    }

    private func receive(on connection: NWConnection) {
        connection.receiveMessage { [weak self, weak connection] data, _, _, error in
            guard let self, let connection, error == nil, let data,
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let type = object["type"] as? String else { return }
            let requestID = object["id"] as? String ?? ""
            switch type {
            case "hello":
                self.send(self.hello, on: connection)
                for frame in self.afterHello { self.send(frame, on: connection) }
            case "session_list_request":
                self.reply(["type": "session_list_response", "requestId": requestID, "sessions": []], on: connection)
            case "session_profiles_request":
                self.lock.lock(); self.lookups += 1; let answer = self.answering; self.lock.unlock()
                if answer, let golden = try? FixtureConformanceTests.edited("session_profiles_response", ["requestId": requestID]) {
                    self.send(golden, on: connection)
                }
            case "create_session_request":
                self.lock.lock(); self.creates += 1; self.createID = requestID; self.lock.unlock()
            default: break
            }
            self.receive(on: connection)
        }
    }

    private func reply(_ fields: [String: Any], on connection: NWConnection) {
        var frame = fields
        frame["id"] = UUID().uuidString.lowercased()
        frame["timestamp"] = "2026-12-02T00:00:00.000Z"
        if let data = try? JSONSerialization.data(withJSONObject: frame) { send(data, on: connection) }
    }

    private func send(_ data: Data, on connection: NWConnection) {
        let context = NWConnection.ContentContext(identifier: "owned-profile-text",
            metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
        connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
    }
}
#endif
