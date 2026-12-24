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

    #if os(macOS)
    @Test @MainActor func filterChipRendersWithSeparateClearButton() async throws {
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
                .padding(RemiTheme.Spacing.m),
                width: ProfilePictures.Width.phone.points,
                colorScheme: look.colorScheme
            )
            defer { surface.close() }
            try await surface.settle()
            try ProfilePictures.write(surface, name: "filter-phone-\(look.rawValue)")
            #expect(surface.shows("Profile filter, Work on Studio"), "\(look)")
            #expect(surface.element("Clear profile filter") != nil, "\(look)")
            #expect(surface.shows("Profile filter, all profiles"), "\(look)")
            #expect(surface.shows("Lab is no longer shared by Studio"), "\(look)")
        }
    }
    #endif
}
