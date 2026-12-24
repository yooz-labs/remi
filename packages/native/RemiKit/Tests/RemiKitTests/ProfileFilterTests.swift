import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Session-list profile filter chip and search (#1789, ADR 0051 A6, A14).
struct ProfileFilterTests {
    private func badge(profileID: String?, label: String?, sharesNondefault: Bool = true) -> RemiSessionProfileBadge? {
        let ref = profileID.flatMap { id in label.map { SessionProfileRef(id: id, label: $0) } }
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
        capable: Bool = true
    ) -> RemiSessionSummary {
        RemiSessionSummary(
            id: id,
            machineID: machineID,
            machineName: machineName,
            name: "Session \(id)",
            harness: "claude",
            project: "remi",
            status: .idle,
            profileBadge: capable ? badge(profileID: profileID, label: profileLabel, sharesNondefault: sharesNondefault) : nil
        )
    }

    @Test func hiddenWhenNoMachineSharesANondefaultProfile() {
        let incapable = [session("1", capable: false)]
        #expect(RemiProfileFilter.options(in: incapable).isEmpty)

        let defaultOnly = [session("1", profileID: nil, profileLabel: nil, sharesNondefault: false)]
        #expect(RemiProfileFilter.options(in: defaultOnly).isEmpty)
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

        // Profile filter narrows strictly by (machineID, profileID).
        #expect(RemiSessionFilter.apply(to: sessions, query: "", machineKey: nil, profileKey: workKey).map(\.id) == ["1"])
        #expect(RemiSessionTriage.filtered(sessions: sessions, scope: .all, query: "", profileKey: workKey).map(\.id) == ["1"])
        #expect(RemiBoardOrder.visible(sessions, machineID: nil, onlyNeedsYou: false, showFinished: true, profileKey: workKey).map(\.id) == ["1"])

        // Search matches profile labels on both iPhone/iPad drawer and Mac session list.
        #expect(RemiSessionFilter.apply(to: sessions, query: "lab", machineKey: nil).map(\.id) == ["2"])
        #expect(RemiSessionTriage.filtered(sessions: sessions, scope: .all, query: "lab").map(\.id) == ["2"])
    }

    @Test func reconcileReportsGoneProfileAndEmptyAndAccessibilityCopy() {
        let workKey = RemiProfileFilterKey(machineID: "m1", profileID: "work")
        let option = RemiProfileFilterOption(key: workKey, label: "Work", machineName: "Studio", disambiguatedTitle: "Work")

        #expect(RemiProfileFilter.emptyMessage(for: option) == "No sessions in Work on Studio")
        #expect(RemiProfileFilter.accessibilityLabel(selected: nil) == "Profile filter, all profiles")
        #expect(RemiProfileFilter.accessibilityLabel(selected: option) == "Profile filter, Work on Studio")

        let stillThere = RemiProfileFilter.reconcile(selection: workKey, remembered: option, options: [option])
        #expect(stillThere.selection == workKey && stillThere.goneNotice == nil)

        let gone = RemiProfileFilter.reconcile(selection: workKey, remembered: option, options: [])
        #expect(gone.selection == nil)
        #expect(gone.goneNotice == "Work is no longer shared by Studio")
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
                colorScheme: look.colorScheme,
                typeSize: look.typeSize
            )
            defer { surface.close() }
            try await surface.settle()
            try ProfilePictures.write(surface, name: "filter-phone-\(look.rawValue)")
            let dump = surface.elements.map { "\($0.role):\($0.text)" }.filter { !$0.hasSuffix(":") }
            #expect(surface.shows("Profile filter, Work on Studio"), "\(look) elements: \(dump)")
            #expect(surface.element("Clear profile filter") != nil, "\(look) elements: \(dump)")
            #expect(surface.shows("Profile filter, all profiles"), "\(look) elements: \(dump)")
            #expect(surface.shows("Lab is no longer shared by Studio"), "\(look) elements: \(dump)")
        }
    }
    #endif
}
