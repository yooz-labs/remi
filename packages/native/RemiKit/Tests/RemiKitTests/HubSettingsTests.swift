#if os(macOS)
import AppKit
#endif
import Foundation
import RemiUI
import SwiftUI
import Testing
@testable import RemiKit

struct HubSettingsTests {
    private func snapshot(file: String = "config_read_response",
                          edit: ((inout [String: Any]) -> Void)? = nil) throws -> HubConfigSnapshot {
        var data = try FixtureConformanceTests.fixture(file)
        if let edit {
            var object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            edit(&object)
            data = try JSONSerialization.data(withJSONObject: object)
        }
        return try #require(JSONDecoder().decode(HubConfigReadResponse.self, from: data).snapshot)
    }

    @Test func registryDrivesRenderingForNewKeysAndUnknownTypes() throws {
        let snapshot = try snapshot { response in
            guard var settings = response["settings"] as? [[String: Any]], let known = settings.first else { return }
            var added = known
            added["key"] = "extra.fixture_flag"
            added["group"] = "Fixture controls"
            added["title"] = "A registry-only toggle"
            added["description"] = "Escaped \u{202e} title *without Markdown*"
            settings.append(added)
            added["type"] = "future"
            added["key"] = "extra.fixture_future"
            added["value"] = ["future value"]
            settings.append(added)
            response["settings"] = settings
        }
        let screen = RemiHubSettingsPresentation(snapshot: snapshot, appFingerprint: "0123456789abcdef")
        let group = try #require(screen.groups.first { $0.title == "Fixture controls" })
        #expect(group.rows.map(\.id) == ["extra.fixture_flag", "extra.fixture_future"])
        #expect(group.rows.map(\.editable) == [true, false])
        #expect(group.rows.first?.description.contains("\u{202e}") == false)
        #expect(group.rows.first?.description.contains("*without Markdown*") == true)
        #expect(group.rows.last?.value == "Unavailable in this version of Remi")
        #expect(screen.groups.flatMap(\.rows).contains { $0.override == "The hub’s environment overrides this value." })
        let filtered = RemiHubSettingsPresentation(snapshot: snapshot, appFingerprint: "", search: "@modified")
        #expect(filtered.groups.flatMap(\.rows).map(\.id) == ["awake.question_hold_minutes"])
    }

    @Test func missingGrantAndInvalidFileAreReadOnly() throws {
        let fingerprint = "0123456789abcdef"
        let withoutGrant = try snapshot { $0["canWrite"] = false }
        let readable = RemiHubSettingsPresentation(snapshot: withoutGrant, appFingerprint: fingerprint)
        #expect(readable.grantCommand == "remi keys grant 0123456789abcdef settings")
        #expect(readable.groups.flatMap(\.rows).allSatisfy { !$0.editable })
        #expect(RemiHubSettingsPresentation(snapshot: withoutGrant, appFingerprint: "unsafe\ntext").grantCommand == nil)

        let invalid = RemiHubSettingsPresentation(snapshot: try snapshot(file: "config_read_response_invalid_file"),
            appFingerprint: fingerprint)
        #expect(invalid.invalidFile?.contains("config.toml") == true)
        #expect(invalid.grantCommand == nil)
        #expect(invalid.groups.flatMap(\.rows).allSatisfy { !$0.editable })
    }

    @Test func correlationAndRevisionAreBoundToOneSocket() throws {
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: 18799)
        let origin = LocalHubConfigRoute(endpoint: endpoint, generation: UUID(), epoch: UUID(), lifetime: UUID(), key: Data())
        let replacement = LocalHubConfigRoute(endpoint: endpoint, generation: origin.generation, epoch: UUID(),
            lifetime: origin.lifetime, key: origin.key)
        var state = LocalHubConfigState(route: origin)
        let configured = try snapshot()
        state.snapshot = configured
        let reset = HubConfigChange.reset(key: "awake.question_hold_minutes")
        #expect(state.permits(reset, revision: configured.revision))
        #expect(!state.permits(reset, revision: "old"))
        #expect(!state.permits(.set(key: reset.key, value: .integer(1441)), revision: configured.revision))
        #expect(!state.permits(.set(key: reset.key, value: .boolean(true)), revision: configured.revision))
        #expect(!state.permits(.reset(key: "awake.level1"), revision: configured.revision))

        let request = state.begin(.write(change: reset, revision: configured.revision, dryRun: true))
        #expect(state.take("different-id", on: origin) == nil)
        #expect(state.take(request.id, on: replacement) == nil)
        #expect(state.isBusy)
        #expect(state.take(request.id, on: origin) == request.work)
        #expect(state.take(request.id, on: origin) == nil)
        let next = state.begin(.read)
        state.select(replacement)
        #expect(state.take(next.id, on: origin) == nil)
        #expect(state.snapshot == nil && !state.isBusy)
    }

    #if os(macOS)
    @Test(arguments: [1.0, 2.0], [ColorScheme.light, .dark])
    @MainActor func fixtureRowsRenderHeadlessly(scale: Double, scheme: ColorScheme) throws {
        for fixture in ["config_read_response", "config_read_response_invalid_file"] {
            let snapshot = try snapshot(file: fixture)
            let page = RemiHubSettingsPresentation(snapshot: snapshot, appFingerprint: "0123456789abcdef")
            let rows = page.groups.flatMap(\.rows)
            let renderer = ImageRenderer(content: VStack(alignment: .leading) {
                ForEach(rows) { row in RemiHubSettingDetails(row: row, fileValid: snapshot.file.valid) }
            }.padding().frame(width: 420).environment(\.colorScheme, scheme))
            renderer.scale = scale
            let image = try #require(renderer.cgImage)
            #expect(image.width == Int(420 * scale))
            #expect(image.height > Int(100 * scale))
            if let directory = ProcessInfo.processInfo.environment["REMI_MH2B_PREVIEW_DIR"] {
                let bitmap = NSBitmapImageRep(cgImage: image)
                let png = try #require(bitmap.representation(using: .png, properties: [:]))
                let name = "\(fixture)-\(scheme == .dark ? "dark" : "light")-\(Int(scale))x.png"
                try png.write(to: URL(fileURLWithPath: directory).appendingPathComponent(name))
            }
        }
    }
    #endif
}
