#if os(macOS)
import Foundation
import Testing
import UserNotifications
@testable import RemiKit
@testable import RemiPush

/// The usage warning (#1790) as the daemon's own dispatcher seals it, opened by the app and its extension.
@MainActor
struct UsageWarningPushTests {
    private struct Sealed: Decodable, Sendable {
        struct Carrier: Codable, Sendable { let v: Int; let rid: String; let collapseId: String; let sealed: String }
        struct Text: Decodable, Sendable { let title: String; let body: String }
        let machinePublicKey: String
        let rid: String
        let carrier: Carrier
        let text: Text
    }

    private static func seal() async throws -> Sealed {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-swift-usage-warning-\(UUID())")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/usage-warning-push-fixture.ts")
        let environment = ProcessInfo.processInfo.environment
        let process = try await OwnedFixtureProcess(executablePath: "/usr/bin/env", arguments: ["bun", fixture.path],
            currentDirectoryURL: directory,
            environment: ["HOME": directory.path, "REMI_HOME": directory.appendingPathComponent("state").path,
                          "TMPDIR": directory.path, "PATH": environment["PATH"] ?? "/usr/bin:/bin"],
            ownedDirectory: directory, removeDirectoryOnStop: false)
        do {
            let reply = try await process.readJSONObject(timeout: .seconds(60))
            let sealed = try JSONDecoder().decode(Sealed.self, from: JSONSerialization.data(withJSONObject: reply))
            _ = await process.stop(gracefulData: nil, graceTimeout: .seconds(5), termTimeout: .seconds(5))
            return sealed
        } catch {
            _ = await process.stop(gracefulData: nil, graceTimeout: .seconds(1), termTimeout: .seconds(5))
            throw error
        }
    }

    @Test func theHostsWarningOpensWithItsWordsAndNoActions() async throws {
        let sealed = try await Self.seal()
        let (context, opened) = try await OwnedBlockingWork.runKeychain {
            let oracle = try NativePushOracle.load("push-vectors.json")
            let recipient = try #require(((oracle["cases"] as? [[String: Any]])?.first)?["content"] as? [String: Any])
            let content: [String: Any] = ["rid": sealed.rid, "machinePublicKey": sealed.machinePublicKey,
                                          "devicePublicKey": try #require(recipient["devicePublicKey"])]
            let context = try OwnedPushContext(vector: ["content": content], oracle: oracle)
            do {
                let opened = try context.store.open(carrier: JSONEncoder().encode(sealed.carrier))
                #expect(opened.kind == .information && opened.isUsageWarning && opened.sessionID == nil)
                #expect(opened.title == sealed.text.title && opened.title.hasSuffix(": usage warning"))
                #expect(opened.body == sealed.text.body && opened.body.contains("91% used"))
                #expect(opened.category == "none" && opened.options.isEmpty)
                #expect(try context.store.actionSet(for: opened) == nil)
                #expect(RemiPushStore.foregroundCategoryIdentifier(for: opened).isEmpty, "Not even \"Open session\"")

                let shown = UNMutableNotificationContent()
                shown.title = opened.title; shown.body = opened.body
                shown.userInfo = ["remiPush": try JSONSerialization.jsonObject(with: opened.originalCarrier)]
                #expect(context.store.allowsPresentation(shown, policy: .selected(questions: false, turnComplete: false, usageWarning: true)))
                #expect(!context.store.allowsPresentation(shown, policy: .selected(questions: true, turnComplete: true, usageWarning: false)))
                return (context, opened)
            } catch { try? context.cleanup(); throw error }
        }
        do {
            // A tap goes to the usage of the machine that signed the warning, and to no other machine.
            func store(key: Data) -> MachineStore {
                let endpoint = MachineEndpoint(host: "review.example", port: 18790, expectedPublicKey: key.base64EncodedString())
                return MachineStore(profiles: [MachineRouteProfile(machineID: RelayCrypto.hex(RelayCrypto.room(key)), routes: [endpoint],
                    connectionPreference: .localOnly, machinePublicKey: RelayCrypto.b64(key))], identity: ClientIdentity(),
                    clientVersion: "owned-usage-warning", clientId: UUID().uuidString.lowercased(), pushStore: context.store)
            }
            let own = store(key: opened.machine.machinePublicKey), other = store(key: ClientIdentity().publicKeyRaw)
            for store in [own, other] { store.openRelayNotification(carrier: opened.originalCarrier) }
            #expect(own.notificationUsageMachineID == own.machines[0].id)
            #expect(own.notificationSessionDestination == nil && own.relayNotificationChoices.isEmpty)
            #expect(other.notificationUsageMachineID == nil)
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
        } catch {
            await OwnedBlockingWork.runKeychainNoThrow { try? context.cleanup() }
            throw error
        }
    }

    /// The same signed bytes with another kind: 7 opens, anything the app does not know is refused.
    @Test func anUnknownKindOrAUsageWarningWithASessionIsRefused() async throws {
        try await OwnedBlockingWork.runKeychain {
            let oracle = try NativePushOracle.load("push-vectors.json")
            let vector = try #require((oracle["cases"] as? [[String: Any]])?.first { $0["name"] as? String == "turn_complete" })
            func open(kind: UInt8, session: Any) throws -> VerifiedPushNotification {
                let context = try OwnedPushContext(vector: vector, oracle: oracle)
                defer { try? context.cleanup() }
                let payload: [String: Any] = ["type": "informational", "actionable": false, "sessionId": session, "title": "t", "body": "b"]
                return try context.store.open(carrier: OwnedPushContext.resealed(vector, oracle: oracle,
                    payload: JSONSerialization.data(withJSONObject: payload), kind: kind, now: UInt64(Date().timeIntervalSince1970)))
            }
            #expect(try open(kind: 7, session: NSNull()).isUsageWarning)
            #expect(try !open(kind: 5, session: "owned").isUsageWarning)
            for (kind, session) in [(UInt8(7), "owned" as Any), (8, NSNull()), (0, NSNull())] {
                #expect(throws: NativePushCodecError.malformed) { try open(kind: kind, session: session) }
            }
        }
    }
}
#endif
