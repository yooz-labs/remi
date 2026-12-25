#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

@MainActor @Suite(.serialized)
struct ProfileUsageRenderTests {
    struct Scene: Sendable, CustomTestStringConvertible {
        let width: ProfilePictures.Width
        let look: ProfilePictures.Look
        let largest: Bool
        var testDescription: String {
            "\(width.rawValue)-\(look.rawValue)-\(largest ? "accessibility5" : "standard")"
        }
    }

    nonisolated static let scenes = ProfilePictures.Width.allCases.flatMap { width in
        ProfilePictures.Look.allCases.flatMap { look in
            [false, true].map { Scene(width: width, look: look, largest: $0) }
        }
    }

    struct Sample: Identifiable {
        let id: String
        let usage: ProfileUsagePresentation
        var enabled = true
        var online = true
        var detailsExpanded = false
    }

    @Test(arguments: scenes) func usageStatesDrawWithAccessibleReadings(_ scene: Scene) async throws {
        let now = ProfileUsageTests.now
        let (offline, model) = try ProfileManagerRenderTests.makeSeededModel(now: now, offline: true, includesUsage: true)
        defer { offline.stop() }
        let profiles = try ProfileUsageTests.fixtureRows()
        let observed = try ProfileUsageTests.row(["ordinaryUsageAllowed": true])
        let blocked = try #require(profiles.first)
        let withoutReports: [String: Any] = [
            "windows": [], "buckets": [], "ordinaryUsageAllowed": NSNull(), "refreshSource": NSNull(),
            "plan": NSNull(), "planDeclared": NSNull(), "sameAccountAs": NSNull(), "accountChangedAt": NSNull(),
        ]
        let perRequest = try ProfileUsageTests.row(withoutReports.merging(["billing": "api_key"]) { _, new in new })
        let unreported = try ProfileUsageTests.row(withoutReports.merging(["billing": "unreported"]) { _, new in new })
        let changed = try ProfileUsageTests.row(withoutReports.merging([
            "accountChangedAt": now.timeIntervalSince1970 * 1_000, "refreshSource": "codex",
        ]) { _, new in new })
        let unknown = try #require(profiles.last)
        let incomplete = try ProfileUsageTests.row([
            "ordinaryUsageAllowed": NSNull(),
            "windows": [["id": "codex:primary", "source": "codex", "lengthMinutes": 300,
                         "observedAt": now.timeIntervalSince1970 * 1_000]],
        ])
        let sharedSource = try ProfileUsageTests.row([
            "ordinaryUsageAllowed": true,
            "windows": [
                ["id": "codex:primary", "source": "codex", "lengthMinutes": 300,
                 "observedAt": (now.timeIntervalSince1970 - 86_400) * 1_000,
                 "usedPercent": 91, "resetsAt": now.timeIntervalSince1970 + 3 * 86_400],
                ["id": "codex:secondary", "source": "codex", "lengthMinutes": 10_080,
                 "observedAt": now.timeIntervalSince1970 * 1_000,
                 "usedPercent": 45, "resetsAt": now.timeIntervalSince1970 + 9 * 86_400],
            ],
        ])
        let reread = try ProfileUsageTests.row(["refreshSource": "claude", "ordinaryUsageAllowed": true])
        let pastReset = ProfileUsagePresentation(observed, profiles: profiles, now: now.addingTimeInterval(86_400))
        let fixtureRows: [(String, ProfileUsageRow, ProfileUsageOutcome?)] = [
            ("Observed", observed, nil), ("Blocked", blocked, nil), ("API key", perRequest, nil),
            ("Unreported", unreported, nil), ("Unknown", unknown, nil), ("Window without percentage", incomplete, nil),
            ("Account changed", changed, nil), ("Refreshing", observed, nil),
            ("Refreshed", observed, .refreshed), ("Reread", reread, .reread), ("Too soon", observed, .tooSoon),
            ("No live session", observed, .noLiveSession), ("Timeout", observed, .timeout),
            ("Refresh error", observed, .error), ("Not applicable", observed, .notApplicable),
        ]
        let presentations = fixtureRows.map { name, row, outcome in
            var refresh = ProfileUsageRefreshState()
            refresh.isPending = name == "Refreshing"
            refresh.result = outcome.map { .reported(.init($0)) }
            refresh.availableAt = outcome == nil ? nil : ContinuousClock.now.advanced(by: .seconds(30))
            return Sample(id: name, usage: ProfileUsagePresentation(row, profiles: profiles, refresh: refresh, now: now),
                          enabled: !refresh.isPending && outcome == nil)
        } + [
            Sample(id: "Reset passed", usage: pastReset),
            Sample(id: "Offline", usage: pastReset, enabled: false, online: false),
            Sample(id: "Single report source", usage: ProfileUsagePresentation(sharedSource, profiles: profiles, now: now)),
            Sample(id: "Details expanded", usage: ProfileUsagePresentation(sharedSource, profiles: profiles, now: now),
                   detailsExpanded: true),
        ]

        for start in stride(from: 0, to: presentations.count, by: 5) {
            let cases = Array(presentations.dropFirst(start).prefix(5))
            let view = ProfileRenderSurface(
                gallery(cases, scene: scene, offline: RemiProfileUsageConnectionNote(store: offline, machineID: model.machineID)),
                width: scene.width.points, colorScheme: scene.look.colorScheme
            )
            defer { view.close() }
            try await view.settle()
            #expect(!view.shows("Refresh available after 30 seconds"))
            let visibleWindows = cases.flatMap { sample in
                sample.usage.windows + (sample.detailsExpanded ? sample.usage.buckets.flatMap(\.windows) : [])
            }
            let expectedLabels = Dictionary(grouping: visibleWindows, by: \.accessibilityValue)
            let elements = view.elements
            for (label, windows) in expectedLabels {
                #expect(elements.filter { $0.text == label }.count == windows.count)
            }
            for sample in cases {
                #expect(view.shows(sample.id))
                if let status = sample.usage.status { #expect(view.shows(status)) }
            }
            if cases.contains(where: \.detailsExpanded) {
                #expect(view.shows("Other limits reported by Codex"))
                #expect(view.elements.filter { $0.text == "Reported by Codex" }.count == 1)
            } else {
                #expect(!view.shows("Other limits reported by Codex"))
                #expect(!view.shows("Codex plan:"))
            }
            try write(view, name: "usage-\(scene.testDescription)-\(start / 5 + 1)")
        }
    }

    @Test func refreshTargetAndPositionSurviveTheProgressSwap() async throws {
        let now = ProfileUsageTests.now
        let row = try ProfileUsageTests.row(["ordinaryUsageAllowed": true])
        var progress = ProfileUsageRefreshState()
        progress.isPending = true
        let ready = ProfileUsagePresentation(row, profiles: [], now: now)
        let running = ProfileUsagePresentation(row, profiles: [], refresh: progress, now: now)
        let scene = Scene(width: .phone, look: .light, largest: false)
        let readyView = ProfileRenderSurface(gallery([Sample(id: "Work profile", usage: ready)], scene: scene),
                                             width: scene.width.points)
        let runningView = ProfileRenderSurface(gallery([Sample(id: "Work profile", usage: running, enabled: false)], scene: scene),
                                               width: scene.width.points)
        defer { readyView.close(); runningView.close() }
        try await readyView.settle()
        try await runningView.settle()
        let before = try #require(readyView.element("Refresh"))
        let during = try #require(runningView.element("Refresh"))
        let beforeFrame = readyView.localFrame(of: before)
        let duringFrame = runningView.localFrame(of: during)
        #expect(beforeFrame.width >= 44 && beforeFrame.height >= 44)
        #expect(beforeFrame == duringFrame)
        #expect(before.isEnabled && !during.isEnabled)
    }

    nonisolated static let screenScenes = [
        Scene(width: .phone, look: .light, largest: false),
        Scene(width: .pad, look: .dark, largest: true),
        Scene(width: .mac, look: .dark, largest: false),
    ]

    @Test(arguments: screenScenes) func realScreensOpenTheProfileFromOneRowControl(_ scene: Scene) async throws {
        let now = ProfileUsageTests.now
        let (store, model) = try ProfileManagerRenderTests.makeSeededModel(now: now, includesUsage: true)
        let (offlineStore, offlineModel) = try ProfileManagerRenderTests.makeSeededModel(
            now: now, offline: true, includesUsage: true
        )
        defer { store.stop(); offlineStore.stop() }
        let entry = try #require(model.entry(for: "work"))

        var selected: [String] = []
        let row = screen(RemiProfileListContent(
            model: model, previewNow: now, onSelect: { selected.append($0.id) }
        ).padding(RemiTheme.Spacing.m), scene: scene)
        let detail = screen(RemiProfileDetailView(model: model, entry: entry, now: now), scene: scene)
        let machine = screen(RemiMachineUsageView(store: offlineStore, machineID: offlineModel.machineID, fixedNow: now),
                             scene: scene)
        defer { row.close(); detail.close(); machine.close() }
        for (name, view) in [("row", row), ("detail", detail), ("machine", machine)] {
            try await view.settle()
            let reading = try #require(view.elements.first { $0.text.contains("90 percent used") })
            #expect(view.localFrame(of: reading).maxX <= scene.width.points + 1)
            #expect(view.shows("Blocked by Codex"))
            if name != "detail" { try write(view, name: "usage-screen-\(name)-\(scene.testDescription)") }
        }
        #expect(machine.shows("Offline; showing the last known readings."))
        let guide = try #require(machine.element("About profile usage", role: .link))
        if scene.width != .mac { #expect(machine.localFrame(of: guide).height >= 44) }

        #expect(!row.shows("Refresh") && !row.shows("Details") && !row.shows("Usage unknown"))
        let controls = row.elements.filter { $0.role == NSAccessibility.Role.button.rawValue && $0.text.hasPrefix("Profile Work") }
        #expect(controls.count == 1)
        #expect(row.elements.filter { $0.text.contains("90 percent used") }.count == 1)
        let control = try #require(controls.first)
        #expect(control.text.contains("This machine's default"))
        #expect(control.text.contains("90 percent used"))
        #expect(control.text.contains("Claude Code, Signed in"))
        #expect(row.localFrame(of: control).height >= 44)
        try await row.press(control.text)
        #expect(selected == ["work"])
    }

    private func screen(_ view: some View, scene: Scene) -> ProfileRenderSurface {
        ProfileRenderSurface(
            view
                .font(scene.largest ? .system(size: 22) : .body)
                .environment(\.dynamicTypeSize, scene.largest ? .accessibility5 : .large)
                .environment(\.remiProfileUsageLargePreview, scene.largest)
                .environment(\.remiProfileTouchTargetFloor, scene.width != .mac),
            width: scene.width.points, height: scene.largest ? 1350 : 900, colorScheme: scene.look.colorScheme
        )
    }

    private func write(_ view: ProfileRenderSurface, name: String) throws {
        let png = try #require(try view.bitmap().representation(using: .png, properties: [:]))
        try png.write(to: picturesDirectory().appendingPathComponent(name + ".png"))
    }

    private func gallery(_ cases: [Sample], scene: Scene, offline: RemiProfileUsageConnectionNote? = nil) -> some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
            ForEach(cases) { sample in
                if !sample.online { offline }
                RemiProfileUsageCard(
                    usage: sample.usage, enabled: sample.enabled, isCurrent: sample.online,
                    largestTextPreview: scene.largest, detailsExpanded: sample.detailsExpanded, onRefresh: {}
                ) {
                    Text(verbatim: sample.id)
                        .font(scene.largest ? .system(size: 32, weight: .semibold) : .headline)
                }
                Divider()
            }
        }
        .padding(RemiTheme.Spacing.m)
        .frame(maxWidth: scene.width == .mac ? remiMacProfileUsageWidth : .infinity)
        .font(scene.largest ? .system(size: 22) : .body)
        .environment(\.dynamicTypeSize, scene.largest ? .accessibility5 : .large)
        .environment(\.remiProfileTouchTargetFloor, scene.width != .mac)
    }

    private func picturesDirectory() throws -> URL {
        let configured = ProcessInfo.processInfo.environment["REMI_USAGE_RENDER_DIR"]
        let defaultDirectory = "/Volumes/S1/yooz/remi/artifacts/session-controls-s2a/pictures"
        let directory = if let configured {
            URL(fileURLWithPath: configured, isDirectory: true)
        } else if FileManager.default.fileExists(atPath: defaultDirectory) {
            URL(fileURLWithPath: defaultDirectory, isDirectory: true)
        } else {
            FileManager.default.temporaryDirectory.appendingPathComponent("remi-usage-pictures", isDirectory: true)
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }
}
#endif
