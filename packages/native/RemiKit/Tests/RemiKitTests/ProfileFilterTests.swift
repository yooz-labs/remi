import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Session-list profile filter chip, option reconciliation and search (#1789, ADR 0051 A6, A14).
struct ProfileFilterTests {
    private func badge(
        profileID: String?,
        label: String?,
        sharesNondefault: Bool = true,
        state: AccountProfileState? = nil
    ) -> RemiSessionProfileBadge? {
        let ref = profileID.flatMap { id in label.map { SessionProfileRef(id: id, label: $0, state: state) } }
        return RemiSessionProfileBadge(evidence: SessionProfileEvidence(
            capable: true,
            sharesNondefault: sharesNondefault,
            profile: ref
        ))
    }

    private func session(
        _ id: String,
        machineID: String = "studio",
        machineName: String = "Studio",
        profileID: String? = "work",
        profileLabel: String? = "Work",
        sharesNondefault: Bool = true,
        capable: Bool = true,
        state: AccountProfileState? = nil
    ) -> RemiSessionSummary {
        RemiSessionSummary(
            id: id,
            machineID: machineID,
            machineName: machineName,
            name: "Session \(id)",
            harness: "claude",
            project: "remi",
            status: .idle,
            profileBadge: capable ? badge(profileID: profileID, label: profileLabel, sharesNondefault: sharesNondefault, state: state) : nil
        )
    }

    @Test func hiddenWhenNoMachineSharesANondefaultOrOnlyRemovedProfilesExist() {
        let incapable = [session("1", capable: false)]
        #expect(RemiProfileFilter.options(in: incapable).isEmpty)

        let defaultOnly = [session("1", profileID: nil, profileLabel: nil, sharesNondefault: false)]
        #expect(RemiProfileFilter.options(in: defaultOnly).isEmpty)

        // Point 7: a removed profile is never offered as an ordinary filter choice.
        let removedOnly = [session("1", profileID: "work", profileLabel: "Work", state: .removed)]
        #expect(RemiProfileFilter.options(in: removedOnly).isEmpty)
    }

    @Test func disambiguatesRepeatedLabelsAcrossMachinesAndNarrowsByMachine() {
        let machines = [
            RemiMachineSummary(id: "m1", name: "Studio", address: "10.0.0.1:18765", reachability: .connected, transport: .direct, sessionCount: 2),
            RemiMachineSummary(id: "m2", name: "Laptop", address: "10.0.0.2:18765", reachability: .connected, transport: .direct, sessionCount: 2),
        ]
        let sessions = [
            session("1", machineID: "m1", machineName: "Studio", profileID: "work", profileLabel: "Work"),
            session("2", machineID: "m1", machineName: "Studio", profileID: nil, profileLabel: nil),
            session("3", machineID: "m2", machineName: "Laptop", profileID: "work", profileLabel: "Work"),
            session("4", machineID: "m2", machineName: "Laptop", profileID: "personal", profileLabel: "Personal"),
        ]

        let allOptions = RemiProfileFilter.options(in: sessions, machines: machines)
        #expect(allOptions.first?.key == RemiProfileFilterKey(machineID: "m1", profileID: "default"))
        #expect(allOptions.map(\.disambiguatedTitle) == ["Default sign-in", "Work · Studio", "Work · Laptop", "Personal"])

        let studioOnly = RemiProfileFilter.options(in: sessions, machines: machines, machineKey: "m1")
        #expect(studioOnly.map(\.disambiguatedTitle) == ["Default sign-in", "Work"])
    }

    @Test func filtersDrawerMacAndBoardAndMatchesProfileLabelsInSearch() {
        let workKey = RemiProfileFilterKey(machineID: "m1", profileID: "work")
        let sessions = [
            session("1", machineID: "m1", machineName: "Studio", profileID: "work", profileLabel: "Work"),
            session("2", machineID: "m1", machineName: "Studio", profileID: "lab", profileLabel: "Lab"),
            session("3", machineID: "m2", machineName: "Laptop", profileID: "work", profileLabel: "Work"),
        ]

        #expect(RemiSessionFilter.apply(to: sessions, query: "", machineKey: nil, profileKey: workKey).map(\.id) == ["1"])
        #expect(RemiSessionTriage.filtered(sessions: sessions, scope: .all, query: "", profileKey: workKey).map(\.id) == ["1"])
        #expect(RemiBoardOrder.visible(sessions, machineID: nil, onlyNeedsYou: false, showFinished: true, profileKey: workKey).map(\.id) == ["1"])

        #expect(RemiSessionFilter.apply(to: sessions, query: "lab", machineKey: nil).map(\.id) == ["2"])
        #expect(RemiSessionTriage.filtered(sessions: sessions, scope: .all, query: "lab").map(\.id) == ["2"])
    }

    @Test @MainActor func filterStateClearsWhenProfileDisappearsEvenWithSameSessionIDsAndSaysItOnce() {
        // Point 7: when session `1` loses its `work` profile while keeping id `"1"`, the active
        // filter clears and reports the gone notice once.
        let before = [
            session("1", machineID: "m1", machineName: "Studio", profileID: "work", profileLabel: "Work"),
        ]
        let initialOptions = RemiProfileFilter.options(in: before)
        let workKey = RemiProfileFilterKey(machineID: "m1", profileID: "work")
        let state = RemiProfileFilterState()
        state.select(workKey, options: initialOptions)
        #expect(state.selection == workKey)

        // Same session id `"1"`, but `work` is now removed -> options become empty.
        let after = [
            session("1", machineID: "m1", machineName: "Studio", profileID: "work", profileLabel: "Work", state: .removed),
        ]
        let nextOptions = RemiProfileFilter.options(in: after)
        #expect(nextOptions.isEmpty)
        #expect(state.reconcile(options: nextOptions))
        #expect(state.selection == nil)
        #expect(state.goneNotice == "Work is no longer shared by Studio")

        // A second reconcile after dismissing does not repeat the notice.
        state.dismissGoneNotice()
        #expect(!state.reconcile(options: nextOptions))
        #expect(state.goneNotice == nil)
    }

    @Test @MainActor func reAdmissionGreetingDoesNotClearFilterUntilCompleteListArrives() throws {
        // Round 2 decision 6: re-admission hello clears profile records until the replacement
        // session census arrives; the filter must stay intact at hello and only clear once the
        // complete session list of the present connection lacks its profile.
        let studio = MachineEndpoint(host: "192.0.2.40", port: 28100)
        let key = Data(repeating: 7, count: 32)
        let store = MachineStore(endpoints: [studio], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let generation = try #require(store.connectionGenerations[studio])
        store.ownedObserveParentHello(studio, key: key)
        let machineIdentity = try MachineIdentityVerifier.machineID(forPublicKey: key)
        let helloData = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil, "sessionId": nil,
            "capabilities": ["session_profiles", "profile_status"],
            "harnesses": ["claude"],
            "machine": ["id": machineIdentity, "name": "Studio", "platform": "darwin",
                        "remiVersion": "0.9.8", "harnesses": ["claude"], "capabilities": []],
        ])
        let hello = try JSONDecoder().decode(HelloAckMessage.self, from: helloData)
        store.receive(.hello(hello, authorityPublicKey: key), from: studio, generation: generation)

        func census(includeWork: Bool) throws {
            let sessionsPayload: [[String: Any]] = includeWork
                ? [[
                    "sessionId": "s1", "name": "Session 1", "projectPath": "/tmp/repo",
                    "status": "idle", "source": "daemon", "harness": "claude",
                    "profile": ["id": "work", "label": "Work"],
                ]]
                : [[
                    "sessionId": "s1", "name": "Session 1", "projectPath": "/tmp/repo",
                    "status": "idle", "source": "daemon", "harness": "claude",
                ]]
            let payload: [String: Any] = [
                "type": "session_list_response", "id": UUID().uuidString, "timestamp": "2026-01-01T00:00:00.000Z",
                "requestId": UUID().uuidString, "sessions": sessionsPayload,
            ]
            let msg = try JSONDecoder().decode(SessionListResponse.self, from: JSONSerialization.data(withJSONObject: payload))
            store.receive(.sessions(msg), from: studio, generation: generation)
        }

        func summaries() -> ([RemiMachineSummary], [RemiSessionSummary]) {
            let m = store.machines[0]
            let machines = [RemiMachineSummary(
                id: m.id, name: m.displayName, address: m.endpoint.displayAddress,
                reachability: m.status == .connected ? .connected : .connecting,
                transport: .direct, sessionCount: m.activeSessions.count,
                hasCurrentSessionList: m.hasCurrentSessionList
            )]
            let sessions = m.sessions.map { s in
                RemiSessionSummary(
                    id: s.sessionId, machineID: m.id, machineName: m.displayName,
                    name: s.name ?? "s", harness: "claude", project: "repo", status: .idle,
                    profileBadge: RemiSessionProfileBadge(evidence: store.sessionProfileEvidence(machineID: m.id, sessionID: s.sessionId))
                )
            }
            return (machines, sessions)
        }

        try census(includeWork: true)
        let (m1, s1) = summaries()
        #expect(m1[0].hasCurrentSessionList)
        let initialOptions = RemiProfileFilter.options(in: s1, machines: m1)
        let workKey = RemiProfileFilterKey(machineID: m1[0].id, profileID: "work")
        let state = RemiProfileFilterState()
        state.select(workKey, options: initialOptions)
        #expect(state.selection == workKey)

        // Re-admission hello arrives before replacement census: hasCurrentSessionList resets to false,
        // options drop temporarily, yet the filter must NOT clear or announce removal.
        store.receive(.hello(hello, authorityPublicKey: key), from: studio, generation: generation)
        let (mHello, sHello) = summaries()
        #expect(!mHello[0].hasCurrentSessionList)
        // The list stays on screen: the hub greets again on the same connection.
        #expect(store.machines[0].hasLoadedSessions)
        let helloOptions = RemiProfileFilter.options(in: sHello, machines: mHello)
        #expect(helloOptions.isEmpty)
        #expect(!state.reconcile(options: helloOptions, machines: mHello))
        #expect(state.selection == workKey)
        #expect(state.goneNotice == nil)

        // Replacement census WITH `work` restores the chip and keeps the filter.
        try census(includeWork: true)
        let (mRestored, sRestored) = summaries()
        #expect(mRestored[0].hasCurrentSessionList)
        let restoredOptions = RemiProfileFilter.options(in: sRestored, machines: mRestored)
        #expect(!state.reconcile(options: restoredOptions, machines: mRestored))
        #expect(state.selection == workKey)
        #expect(state.goneNotice == nil)

        // A complete list WITHOUT `work` now ends the filter and announces it once.
        try census(includeWork: false)
        let (mGone, sGone) = summaries()
        let goneOptions = RemiProfileFilter.options(in: sGone, machines: mGone)
        #expect(state.reconcile(options: goneOptions, machines: mGone))
        #expect(state.selection == nil)
        #expect(state.goneNotice == "Work is no longer shared by Studio")
    }

    #if os(macOS)
    @Test @MainActor func filterChipRendersWithSeparateClearButtonAndMeasuresDrawnPhoneTargetFrames() async throws {
        // Round 2 decision 8: measure actual drawn control frames at iPhone touch target floor.
        let workKey = RemiProfileFilterKey(machineID: "m1", profileID: "work")
        let options = [
            RemiProfileFilterOption(key: workKey, label: "Work", machineName: "Studio", disambiguatedTitle: "Work · Studio"),
            RemiProfileFilterOption(key: .init(machineID: "m2", profileID: "work"), label: "Work", machineName: "Laptop", disambiguatedTitle: "Work · Laptop"),
        ]
        for look in ProfilePictures.Look.allCases {
            let surface = ProfileRenderSurface(
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                    RemiProfileFilterChip(options: options, selection: .constant(workKey))
                    RemiProfileFilterChip(options: options, selection: .constant(nil), goneNotice: "Lab is no longer shared by Studio")
                }
                .padding(RemiTheme.Spacing.m)
                .environment(\.remiProfileTouchTargetFloor, true),
                width: ProfilePictures.Width.phone.points,
                colorScheme: look.colorScheme
            )
            defer { surface.close() }
            try await surface.settle()
            try ProfilePictures.write(surface, name: "filter-phone-\(look.rawValue)")
            let menu = try #require(surface.element("Profile filter, Work on Studio"), "\(look)")
            let clear = try #require(surface.element("Clear profile filter"), "\(look)")
            let menuFrame = surface.localFrame(of: menu)
            let clearFrame = surface.localFrame(of: clear)
            #expect(menuFrame.height >= 44, "Drawn menu chip height \(menuFrame.height) < 44 in \(look)")
            #expect(clearFrame.width >= 44 && clearFrame.height >= 44, "Drawn clear button \(clearFrame.size) < 44x44 in \(look)")
            #expect(surface.shows("Profile filter, all profiles"), "\(look)")
            #expect(surface.shows("Lab is no longer shared by Studio"), "\(look)")
        }
    }
    #endif
}
