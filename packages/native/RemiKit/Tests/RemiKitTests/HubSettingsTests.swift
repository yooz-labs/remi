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

        // An invalid file stays read-only even when the hub also claims the grant and writable rows.
        let claimed = try snapshot(file: "config_read_response_invalid_file") { response in
            response["canWrite"] = true
            guard var rows = response["settings"] as? [[String: Any]] else { return }
            for index in rows.indices { rows[index]["writable"] = true }
            response["settings"] = rows
        }
        #expect(!claimed.file.valid && claimed.canWrite)
        #expect(claimed.settings.allSatisfy { $0.writable })
        let claimedPage = RemiHubSettingsPresentation(snapshot: claimed, appFingerprint: fingerprint)
        #expect(claimedPage.groups.flatMap(\.rows).allSatisfy { !$0.editable })
        #expect(claimedPage.grantCommand == nil)
        #expect(claimedPage.invalidFile != nil)
        let route = LocalHubConfigRoute(endpoint: MachineEndpoint(host: "127.0.0.1", port: 18799), generation: UUID(),
            epoch: UUID(), lifetime: UUID(), key: Data())
        var state = LocalHubConfigState(route: route)
        state.snapshot = claimed
        for setting in claimed.settings {
            #expect(!state.permits(.reset(key: setting.key), revision: claimed.revision))
            for value in [HubConfigValue.boolean(true), .boolean(false), .integer(1), .integer(60)] {
                #expect(!state.permits(.set(key: setting.key, value: value), revision: claimed.revision))
            }
        }
    }

    @Test func integerRowsNameTheirAllowedRange() throws {
        let rows = try RemiHubSettingsPresentation(snapshot: snapshot(), appFingerprint: "").groups.flatMap(\.rows)
        let minutes = try #require(rows.first { $0.id == "awake.question_hold_minutes" })
        #expect(minutes.allowedRange == "1 to 1440 minutes")
        #expect(minutes.integerProblem == "Enter a whole number. Allowed: 1 to 1440 minutes.")
        let flag = try #require(rows.first { $0.id == "awake.level1" })
        #expect(flag.allowedRange == nil)
        let unbounded = try snapshot { response in
            guard var settings = response["settings"] as? [[String: Any]],
                  let index = settings.firstIndex(where: { $0["key"] as? String == "awake.question_hold_minutes" })
            else { return }
            settings[index]["min"] = nil
            settings[index]["max"] = 99_999_999_999_999_999 as Int
            settings[index]["unit"] = "min\u{202e}utes"
            response["settings"] = settings
        }
        let wide = try #require(RemiHubSettingsPresentation(snapshot: unbounded, appFingerprint: "").groups
            .flatMap(\.rows).first { $0.id == "awake.question_hold_minutes" })
        #expect(wide.allowedRange?.hasPrefix("9007199254740991 ") == true)
        #expect(wide.allowedRange?.hasSuffix(" or less") == true)
        #expect(wide.allowedRange?.contains("\u{202e}") == false)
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

    // MARK: MachineStore replies on an owned, unstarted connection

    /// A store whose one saved machine is this Mac's approved hub, admitted on a fenced socket with
    /// the settings capability, and whose connection never opens a real socket. Nothing in these
    /// tests yields, so a request's send and timeout tasks never run: each reply below is the only
    /// thing that can settle the pending request.
    @MainActor private struct ConfigHarness {
        let hub = ClientIdentity()
        let store: MachineStore
        let endpoint: MachineEndpoint
        let generation: UUID
        let epoch: UUID
        let responder: LocalHubResponder

        init() throws {
            let app = ClientIdentity()
            responder = LocalHubResponder(port: 18794, authRequired: true, fingerprint: hub.fingerprint)
            endpoint = MachineEndpoint(host: "127.0.0.1", port: responder.port, expectedFingerprint: hub.fingerprint)
            store = MachineStore(endpoints: [endpoint], identity: app, clientVersion: "MH2B", clientId: "owned-settings")
            store.ownedSuppressConnectionStart = true
            store.start()
            generation = try #require(store.connectionGenerations[endpoint])
            store.ownedObserveParentHello(endpoint, key: hub.publicKeyRaw)
            epoch = try #require(store.ownedParentEpoch(endpoint))
            let ack = try JSONDecoder().decode(HelloAckMessage.self, from: FixtureConformanceTests.fixture("hello_ack_config"))
            store.receive(.hello(ack, authorityPublicKey: hub.publicKeyRaw), from: endpoint, generation: generation,
                callbackEpoch: epoch)
            try #require(store.localHubConfigRoute(responder) != nil)
        }

        var state: LocalHubConfigState { store.localHubConfig(responder) }

        func deliver(_ event: RemiInboundEvent, generation: UUID? = nil, epoch: UUID? = nil) {
            store.receive(event, from: endpoint, generation: generation ?? self.generation, callbackEpoch: epoch ?? self.epoch)
        }

        /// Answers the pending read with the configured fixture.
        func answerRead() throws {
            let id = try #require(state.pending?.id)
            #expect(state.pending?.work == .read)
            deliver(.hubConfigRead(try HubSettingsTests.read(id: id)))
            try #require(state.snapshot != nil && !state.isBusy)
        }
    }

    static func object(_ fixture: String) throws -> [String: Any] {
        try #require(try JSONSerialization.jsonObject(with: FixtureConformanceTests.fixture(fixture)) as? [String: Any])
    }

    static func read(id: String, edit: (inout [String: Any]) -> Void = { _ in }) throws -> HubConfigReadResponse {
        var object = try object("config_read_response")
        object["requestId"] = id
        edit(&object)
        return try JSONDecoder().decode(HubConfigReadResponse.self, from: JSONSerialization.data(withJSONObject: object))
    }

    static func write(id: String, edit: (inout [String: Any]) -> Void = { _ in }) throws -> HubConfigWriteResponse {
        var object = try object("config_write_response")
        object["requestId"] = id
        edit(&object)
        return try JSONDecoder().decode(HubConfigWriteResponse.self, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test @MainActor func repliesForAnotherRequestOrSocketAreIgnored() throws {
        let harness = try ConfigHarness()
        defer { harness.store.stop() }
        harness.store.selectLocalHubConfig(harness.responder)
        let read = try #require(harness.state.pending)
        #expect(read.work == .read)
        let other = try Self.read(id: "another-request")
        let matching = try Self.read(id: read.id)
        harness.deliver(.hubConfigRead(other))
        harness.deliver(.hubConfigRead(matching), epoch: UUID())
        harness.deliver(.hubConfigRead(matching), generation: UUID())
        // A write reply carrying the read's id is not an answer to a read.
        harness.deliver(.hubConfigWrite(try Self.write(id: read.id)))
        #expect(harness.state.pending == read)
        #expect(harness.state.snapshot == nil)
        harness.deliver(.hubConfigRead(matching))
        let snapshot = try #require(harness.state.snapshot)
        #expect(!harness.state.isBusy)

        let key = "awake.question_hold_minutes"
        harness.store.editLocalHubConfig(.set(key: key, value: .integer(60)), revision: snapshot.revision,
            responder: harness.responder)
        let dryRun = try #require(harness.state.pending)
        #expect(dryRun.work == .write(change: .set(key: key, value: .integer(60)), revision: snapshot.revision, dryRun: true))
        let validated = try Self.write(id: dryRun.id) { response in
            response["dryRun"] = true
            response["revision"] = snapshot.revision
            response["changes"] = [["key": key, "value": 60, "appliesAt": "new-session"]]
        }
        harness.deliver(.hubConfigWrite(try Self.write(id: "another-request") { $0["dryRun"] = true }))
        harness.deliver(.hubConfigWrite(validated), epoch: UUID())
        harness.deliver(.hubConfigWrite(validated), generation: UUID())
        harness.deliver(.hubConfigRead(try Self.read(id: dryRun.id)))
        #expect(harness.state.pending == dryRun)
        #expect(harness.state.snapshot == snapshot)
        #expect(harness.state.notice == nil)

        // The matching reply commits exactly once, under a new id.
        harness.deliver(.hubConfigWrite(validated))
        let commit = try #require(harness.state.pending)
        #expect(commit.id != dryRun.id)
        #expect(commit.work == .write(change: .set(key: key, value: .integer(60)), revision: snapshot.revision, dryRun: false))
        harness.deliver(.hubConfigWrite(validated))
        #expect(harness.state.pending == commit)
    }

    @Test @MainActor func aRefusedReadDecodesAndExplainsTheEmptyEditor() throws {
        let refusal = Data(#"""
            {"type":"config_read_response","id":"r","timestamp":"2026-12-16T00:00:00.000Z","requestId":"x","ok":false,
             "error":{"code":"CONFIG_NOT_PERMITTED","message":"This client may not read settings."}}
            """#.utf8)
        let decoded = try JSONDecoder().decode(HubConfigReadResponse.self, from: refusal)
        #expect(decoded.snapshot == nil)
        #expect(decoded.error == HubConfigProblem(code: "CONFIG_NOT_PERMITTED", message: "This client may not read settings.", key: nil))
        // `ok: false` without its error does not decode into an empty success.
        let bare = Data(#"{"type":"config_read_response","requestId":"x","ok":false}"#.utf8)
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(HubConfigReadResponse.self, from: bare) }

        let harness = try ConfigHarness()
        defer { harness.store.stop() }
        harness.store.selectLocalHubConfig(harness.responder)
        let read = try #require(harness.state.pending)
        harness.deliver(.hubConfigRead(try Self.read(id: read.id) { response in
            response["ok"] = false
            response["error"] = ["code": "CONFIG_NOT_PERMITTED", "message": "This client may not read settings."]
        }))
        #expect(harness.state.snapshot == nil)
        #expect(!harness.state.isBusy)
        #expect(harness.state.notice == .init(key: nil, message: "This client may not read settings."))

        // An empty message falls back to the app's own sentence.
        harness.store.refreshLocalHubConfig(harness.responder)
        let retry = try #require(harness.state.pending)
        harness.deliver(.hubConfigRead(try Self.read(id: retry.id) { response in
            response["ok"] = false
            response["error"] = ["code": "CONFIG_READ_FAILED", "message": ""]
        }))
        #expect(harness.state.notice == .init(key: nil, message: "Could not read this Mac's settings."))
    }

    @Test(arguments: ["committed", "otherKey", "otherValue", "reset", "movedRevision", "twoChanges"])
    @MainActor func anUnexpectedDryRunReplyNeverCommits(_ variant: String) throws {
        let harness = try ConfigHarness()
        defer { harness.store.stop() }
        harness.store.selectLocalHubConfig(harness.responder)
        try harness.answerRead()
        let snapshot = try #require(harness.state.snapshot)
        let key = "awake.question_hold_minutes"
        let change = HubConfigChange.set(key: key, value: .integer(60))
        harness.store.editLocalHubConfig(change, revision: snapshot.revision, responder: harness.responder)
        let dryRun = try #require(harness.state.pending)
        #expect(dryRun.work == .write(change: change, revision: snapshot.revision, dryRun: true))

        var applied: [String: Any] = ["key": key, "value": 60, "appliesAt": "new-session"]
        var dryRunFlag = true
        var revision = snapshot.revision
        var changes: [[String: Any]] { [applied] }
        var extra: [[String: Any]] = []
        switch variant {
        case "committed": dryRunFlag = false
        case "otherKey": applied["key"] = "awake.level1"
        case "otherValue": applied["value"] = 61
        case "reset": applied["reset"] = true
        case "movedRevision": revision = "fixture-revision-moved"
        default: extra = [["key": "awake.level1", "value": false, "appliesAt": "new-session"]]
        }
        let reply = try Self.write(id: dryRun.id) { response in
            response["dryRun"] = dryRunFlag
            response["revision"] = revision
            response["changes"] = changes + extra
        }
        harness.deliver(.hubConfigWrite(reply))

        // No `dryRun: false` write follows: the only request now pending is a fresh read, the editor
        // is cleared for it, and the row says why.
        let next = try #require(harness.state.pending)
        #expect(next.work == .read)
        #expect(next.id != dryRun.id)
        #expect(harness.state.snapshot == nil)
        #expect(harness.state.notice?.key == key)
        #expect(harness.state.notice?.message == "The hub returned an unexpected result. Check the current settings.")
        try harness.answerRead()
        #expect(harness.state.notice?.key == key)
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
