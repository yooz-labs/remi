#if os(macOS) && DEBUG
import Foundation
import Testing
import UniformTypeIdentifiers
@testable import RemiKit
@testable import RemiPush
@testable import RemiUI

/// An admitted socket and a stored device key that is not the proven one any more.
extension UnifiedComposerSourceTests {
    /// The device key in a Keychain that is kept in memory, through the app's own identity store.
    @MainActor private final class OwnedKey {
        let identity: ClientIdentity
        private let scope: NativeFixtureKeychainScope
        private let push: RemiPushStore
        private let keychain = FixtureOperations()
        private let root = FileManager.default.temporaryDirectory.appendingPathComponent("remi-fixture-\(UUID().uuidString)")

        init() throws {
            let id = UUID().uuidString.lowercased(), base = "TESTTEAM.live.yooz.remi.fixture.\(id)"
            let groups = [".identity", ".image", ".push"].map { base + $0 }
            scope = try .validate(arguments: ["--remi-debug-fixture-keychain"], bundleID: "live.yooz.remi.fixture.\(id)", identifier: id,
                                  identityGroup: groups[0], imageGroup: groups[1], pushGroup: groups[2],
                                  entitledGroups: groups, applicationGroups: [])
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
            push = try RemiPushStore.configured(fixture: scope, root: root, operations: keychain.operations)
            identity = try ClientIdentityStore(fixture: scope, pushStore: push, operations: keychain.operations).loadOrCreate()
        }

        func replace() throws {
            let fresh = ClientIdentity()
            _ = try NativeIdentityRecordStore.importIdentity(
                authority: NativePushAuthorityAdapter(push), accessGroup: scope.identity.accessGroup,
                pkcs8: Ed25519PKCS8.encode(fresh.privateKey), publicKey: fresh.publicKeyRaw, replacing: identity.revision,
                service: scope.identity.service, account: scope.identity.account,
                operations: keychain.operations, allowLegacyMigration: false)
        }

        func close() { try? FileManager.default.removeItem(at: root) }
    }

    /// No released path replaces the key while the app runs. If the stored key is not the proven one all
    /// the same, a socket that was admitted with the old one writes no message and no image any more.
    private func stopsWithItsKey(_ mode: String) async throws {
        let key = try OwnedKey()
        defer { key.close() }
        try await exercise(mode, ["native-images"], identity: key.identity) { fixture in
            try await ready(fixture, "claude")
            #expect(await fixture.send("with the proven key", to: "claude"))
            try await fixture.run("claude", "idle")
            // The key changes while an upload is on its way: the rest of it stays here.
            let large = try Self.largeImage()
            let upload = Task { await fixture.stage(large, .png, on: "claude") }
            try await until("the upload", state: { fixture.image("claude") }) {
                if case .uploading(1..., _) = fixture.box("claude")?.image { true } else { false }
            }
            try key.replace()
            await upload.value
            #expect(fixture.box("claude")?.image == .expired)
            try await Task.sleep(for: .milliseconds(300))
            let before = try await fixture.frames("claude")
            await fixture.store.dismissImageAttachment(machineID: fixture.machineID, sessionID: fixture.id("claude"))
            #expect(await !fixture.send("after the key changed", to: "claude"))
            #expect(fixture.box("claude")?.sentence == ComposerNotice.deviceKeyUnproven.sentence)
            #expect(fixture.draft("claude").text == "after the key changed")
            await fixture.stage(try Self.image("fixture.png"), .png, on: "claude")
            #expect(fixture.box("claude")?.image != .ready)
            try await Task.sleep(for: .milliseconds(300))
            #expect(try await fixture.frames("claude") == before)
        }
    }

    /// The same for the messages of v0.9.7, which older daemons and hubs still get.
    private func stopsTheOlderWay(_ mode: String, _ flag: String) async throws {
        let key = try OwnedKey()
        defer { key.close() }
        try await exercise(mode, [flag], identity: key.identity) { fixture in
            for harness in ["claude", "codex"] {
                try await until("the older box of \(harness)") {
                    fixture.box(harness) == nil && fixture.row(harness).map {
                        fixture.store.nativeChatAvailable(machineID: fixture.machineID, session: $0)
                    } == true
                }
            }
            try key.replace()
            #expect(await !fixture.send("typed", to: "claude"))
            #expect(fixture.store.latestOperationError == ComposerNotice.deviceKeyUnproven.sentence)
            #expect(fixture.draft("claude").text == "typed")
            fixture.store.clearLatestError()
            // This one leaves the draft at once, so its row says it and keeps the text.
            #expect(await fixture.send("structured", to: "codex"))
            try await until("the refusal") { fixture.rows("codex").last?.delivery == .notSent(.deviceKeyUnproven) }
            #expect(fixture.store.latestOperationError == ComposerNotice.deviceKeyUnproven.sentence)
            let row = try #require(fixture.rows("codex").last)
            #expect(RemiOutgoingState(message: row).guidance == ComposerNotice.deviceKeyUnproven.sentence)
            fixture.store.putBackOutgoing(presentationID: row.presentationID)
            #expect(fixture.draft("codex").text == "structured")
            try await Task.sleep(for: .milliseconds(300))
            for harness in ["claude", "codex"] {
                #expect(try await fixture.frames(harness).values.allSatisfy { $0 == 0 }, "\(harness)")
            }
        }
    }

    @Test func aReplacedKeyStopsTheOlderWay() async throws { try await stopsTheOlderWay("direct", "old-sessions") }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func aReplacedKeyStopsTheOlderWayOnTheRelay() async throws { try await stopsTheOlderWay("relay", "old-hub") }

    @Test func aReplacedKeyStopsTheOpenSocket() async throws { try await stopsWithItsKey("direct-tls") }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func aReplacedKeyStopsTheOpenRelayChannel() async throws { try await stopsWithItsKey("relay") }
}
#endif
