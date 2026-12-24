#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Every sign-in state in the profile row, at each width and in each look (#1789, ADR 0051 A2, A14).
@MainActor @Suite(.serialized)
struct ProfileRowRenderTests {
    struct Scene: CustomTestStringConvertible, Sendable {
        let width: ProfilePictures.Width
        let look: ProfilePictures.Look
        var testDescription: String { "\(width.rawValue) \(look.rawValue)" }
    }

    nonisolated static let scenes = ProfilePictures.Width.allCases.flatMap { width in
        ProfilePictures.Look.allCases.map { Scene(width: width, look: $0) }
    }

    private struct Rows: View {
        let rows: [RemiProfileRowPresentation]

        var body: some View {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(rows) { row in
                    RemiProfileRow(row) {
                        Image(systemName: "chevron.right").foregroundStyle(.tertiary).accessibilityHidden(true)
                    }
                    .padding(.vertical, RemiTheme.Spacing.s)
                    Divider()
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, RemiTheme.Spacing.m)
        }
    }

    static func rows(now: Date) throws -> [RemiProfileRowPresentation] {
        var entries = try ProfilePictures.states(now: now)
        entries.append(ProfileStatusEntry(
            id: "checking", label: "Checking", isDefault: false, selectable: true,
            harnesses: entries[1].harnesses
        ))
        entries.append(ProfileStatusEntry(
            id: "moved", label: "Moved", isDefault: false, selectable: true, harnesses: []
        ))
        let notOwn = try JSONDecoder().decode(
            ProfileStatusHarness.self,
            from: JSONSerialization.data(withJSONObject: [
                "harness": "claude",
                "expects": "api_key",
                "login": "not_own_login",
                "source": "ANTHROPIC_API_KEY",
                "checkedAt": WireTimestamp.string(from: now.addingTimeInterval(-7_200)),
            ])
        )
        entries.append(ProfileStatusEntry(
            id: "key", label: "API key", isDefault: false, selectable: true, harnesses: [notOwn]
        ))
        return entries.map {
            RemiProfileRowPresentation(entry: $0, machineName: "Studio", now: now, checking: $0.id == "checking")
        }
    }

    @Test(arguments: scenes) func everyStateIsDrawn(_ scene: Scene) async throws {
        let now = Date()
        let rows = try Self.rows(now: now)
        let view = ProfileRenderSurface(
            Rows(rows: rows),
            width: scene.width.points,
            colorScheme: scene.look.colorScheme,
            typeSize: scene.look.typeSize
        )
        defer { view.close() }
        try await view.settle()
        try ProfilePictures.write(view, name: "row-\(scene.width.rawValue)-\(scene.look.rawValue)")
        let bitmap = try view.bitmap()
        for agent in rows.flatMap(\.agents) {
            let element = try #require(
                view.elements.first { $0.text == agent.accessibilityLabel },
                "\(agent.accessibilityLabel) is not one element in \(scene)"
            )
            let local = view.localFrame(of: element)
            #expect(local.height > 0 && local.width > 0 && local.minY >= 0 && local.maxY <= view.size.height,
                    "\(agent.text) frame \(local) outside \(view.size) in \(scene)")
            #expect(view.foregroundSamples(bitmap, in: element.frame) > 20, "\(agent.text) is blank in \(scene)")
        }
        for row in rows { #expect(view.shows(row.accessibilityLabel), "\(row.label) in \(scene)") }
    }

    @Test func theLargestTextGrowsTheRow() async throws {
        let rows = Array(try Self.rows(now: Date()).prefix(2))
        func height(_ size: DynamicTypeSize) async throws -> CGFloat {
            let view = ProfileRenderSurface(Rows(rows: rows), width: 390, typeSize: size)
            defer { view.close() }
            try await view.settle()
            let label = try #require(rows[1].agents.first?.accessibilityLabel)
            return try #require(view.elements.first { $0.text == label }).frame.height
        }
        let regular = try await height(.large)
        let largest = try await height(.accessibility5)
        #expect(largest > regular * 1.25, "\(regular) and \(largest)")
    }

    @Test func everySymbolExists() {
        for kind in RemiProfileSignInKind.allCases {
            #expect(NSImage(systemSymbolName: kind.symbol, accessibilityDescription: nil) != nil, "\(kind.symbol)")
        }
    }
}
#endif
