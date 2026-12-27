import CoreGraphics
import Foundation
import ImageIO
import Security
import Testing
import UniformTypeIdentifiers
@testable import RemiKit
@testable import RemiUI

#if os(macOS) && DEBUG
import AppKit

/// The production store against the daemon's own composer service, over real sockets: plain and signed
/// WSS direct connections, a daemon without authentication, and the encrypted relay with its Worker.
///
/// The programs in the terminals are inert. `opencode` is the fixture's test-only session, the only one
/// that queues. Every test body takes the harness as a value and never asks which one it is.
@MainActor @Suite(.serialized)
struct UnifiedComposerSourceTests {
    enum Failure: Error { case deadline(String), command(String) }
    nonisolated static let relayRuns = ProcessInfo.processInfo.environment["REMI_DELIVERY_RELAY_TESTS"] == "1"

    // MARK: - Fixture

    /// A store with its own folders, keychain stand-in and trust, so that nothing of this Mac is read.
    @MainActor final class Client {
        let store: MachineStore
        private let directory: URL
        private var session: URLSession?

        init(identity: ClientIdentity, caPath: String?) throws {
            directory = FileManager.default.temporaryDirectory.appendingPathComponent("remi-composer-store-\(UUID())")
            let profiles = directory.appendingPathComponent("profiles")
            let parent = directory.appendingPathComponent("parent"), root = parent.appendingPathComponent("images")
            for each in [profiles, parent, root] {
                try FileManager.default.createDirectory(at: each, withIntermediateDirectories: true,
                                                        attributes: [.posixPermissions: 0o700])
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: each.path)
            }
            store = MachineStore(profiles: [], identity: identity, clientVersion: "owned-composer",
                                 clientId: UUID().uuidString.lowercased())
            store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: profiles))
            if let caPath {
                let session = try URLSession(configuration: .ephemeral, delegate: OwnedRelayCA(path: caPath), delegateQueue: nil)
                self.session = session
                store.useOwnedTestSession(session)
                store.ownedSecureFixtureAdmissionControl = true
            }
            let keychain = TestImageKeychainBackend(), service = "live.yooz.remi.tests.composer.\(UUID())"
            store.imageStorageFactory = {
                let parentFD = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
                let rootFD = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
                defer { Darwin.close(parentFD); Darwin.close(rootFD) }
                let lease = try ImageDirectoryLease(parent: parentFD, rootName: "images", directory: rootFD)
                return ImageAttachmentStorageHandle(lease: lease, keys: ImageInstallationKeyStore(
                    lease: lease, accessGroup: "9DQ459HAZB.live.yooz.remi", service: service, account: "tests",
                    operations: keychain.operations))
            }
        }

        func close() async {
            let open = Array(store.connections.values)
            await store.suspendForegroundConnectionsAndDrain()
            // The drain has a deadline. A connection that outlives it would open its next socket on an
            // invalidated session, which ends the whole test process.
            for connection in open { await connection.stop() }
            session?.invalidateAndCancel()
            try? FileManager.default.removeItem(at: directory)
        }
    }

    @MainActor struct Fixture {
        let process: OwnedFixtureProcess
        let store: MachineStore
        let identity: ClientIdentity
        let sessions: [String: String]
        var machineID: String { store.machines.first?.id ?? "" }

        func id(_ harness: String) -> String { sessions[harness] ?? "" }

        func row(_ harness: String) -> DiscoverableSession? {
            store.machines.first?.sessions.first { $0.sessionId == id(harness) }
        }

        func image(_ harness: String) -> ImageAttachmentState { store.imageAttachment(machineID: machineID, sessionID: id(harness)) }
        func box(_ harness: String) -> ComposerPresentation? {
            row(harness).flatMap { store.composerPresentation(machineID: machineID, session: $0) }
        }

        func rows(_ harness: String) -> [OutgoingMessage] {
            store.outgoingMessages(machineID: machineID, sessionID: id(harness))
        }

        func key(_ harness: String) -> MachineSessionKey { store.sessionKey(machineID: machineID, sessionID: id(harness)) }
        /// The session's own draft, which every view of it edits.
        func draft(_ harness: String) -> SessionDraft { store.drafts[key(harness)] }

        /// Types the text and sends it as the message bar does.
        func send(_ text: String, to harness: String) async -> Bool {
            let draft = draft(harness), controller = RemiSessionSendController()
            draft.text = text
            let started = controller.submit(
                state: .liveMain(promptWaiting: false), draft: draft,
                hasConfirmedImageDraft: box(harness)?.image == .ready, preserveText: true
            ) { await store.send($0, claudeSessionId: row(harness)?.claudeSessionId) }
            guard started else { return false }
            await controller.waitForInFlightSubmission()
            // A refused text is still in the field, and a taken one is not.
            #expect(draft.text == (controller.sendFailed ? text : ""))
            return !controller.sendFailed
        }

        @discardableResult
        func run(_ harness: String, _ command: String) async throws -> [String: Any] {
            try await process.writeLine("\(harness) \(command)")
            let answer = try await process.readJSONObject()
            guard answer["ok"] as? Bool == true else { throw Failure.command(String(describing: answer)) }
            return answer["value"] as? [String: Any] ?? [:]
        }

        /// How many frames of each family reached the session, by its own count.
        func frames(_ harness: String) async throws -> [String: Int] {
            let stats = try await run(harness, "stats")
            return ["composer", "structured", "typed", "uploads", "inserts"].reduce(into: [:]) { $0[$1] = stats[$1] as? Int }
        }

        /// One message as it arrived, without what differs in every run, in one spelling.
        struct Arrived: Equatable, CustomStringConvertible {
            let description: String
            let type: String
            let content: String
            let attachments: [String]

            @MainActor init(_ frame: [String: Any]) throws {
                var frame = frame
                #expect(UUID(uuidString: frame["id"] as? String ?? "") != nil)
                #expect((frame["timestamp"] as? String).flatMap { MachineStore.parseISO8601($0) } != nil)
                frame["id"] = "id"
                frame["timestamp"] = "now"
                type = frame["type"] as? String ?? ""
                content = frame["content"] as? String ?? ""
                attachments = frame["attachments"] as? [String] ?? []
                description = String(decoding: try JSONSerialization.data(withJSONObject: frame, options: .sortedKeys), as: UTF8.self)
            }

            static func == (left: Self, right: Self) -> Bool { left.description == right.description }
        }

        /// The messages that arrived at the session or the relay hub, whole, and the types of all else.
        func arrived(at place: String = "session", _ harness: String) async throws -> (messages: [Arrived], others: Set<String>) {
            let frames = try #require(try await run(harness, "frames")[place] as? [[String: Any]])
            return (try frames.filter { $0.count > 1 }.map(Arrived.init),
                    Set(frames.filter { $0.count == 1 }.compactMap { $0["type"] as? String }))
        }

        func stage(_ image: Data, _ type: UTType, on harness: String) async {
            await store.stageImage(machineID: machineID, sessionID: id(harness), data: image, sourceContentType: type)
        }
    }

    func until(_ label: String, seconds: Int = 20, state: () -> Any? = { nil }, _ ready: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
        while !ready(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        guard ready() else { throw Failure.deadline("\(label) \(state().map { "\($0)" } ?? "")") }
    }

    /// Starts the fixture and connects one store. `early` runs before the store has heard anything.
    func exercise(_ mode: String, _ flags: [String] = [], identity: ClientIdentity = ClientIdentity(), early: ((Fixture) async -> Void)? = nil,
                          _ body: (Fixture) async throws -> Void) async throws {
        let script = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Integration/unified-composer-fixture.ts")
        let own = try OwnedRecoveryFixture.prepareDirectory()
        let log = own.appendingPathComponent("composer-\(mode).log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let errors = try FileHandle(forWritingTo: log)
        defer { try? errors.close() }
        let process = try await OwnedRecoveryFixture.launch(
            script: script, arguments: [mode, identity.publicKeyBase64] + flags,
            environment: ["TMPDIR": "/private/tmp"],
            bunExecutable: ProcessInfo.processInfo.environment["REMI_DELIVERY_BUN"], directory: own, standardError: errors)
        let stop = Data("stop\n".utf8)
        do {
            let ready = try await process.readJSONObject()
            let sessions = try #require(ready["sessions"] as? [String: [String: Any]])
            #expect(!sessions.values.contains { $0["port"] as? Int == 18765 })
            let client = try Client(identity: identity, caPath: ready["caPath"] as? String)
            let fixture = Fixture(process: process, store: client.store, identity: identity,
                                  sessions: sessions.compactMapValues { $0["sessionId"] as? String })
            do {
                let store = client.store
                let endpoint: MachineEndpoint
                if mode == "relay" {
                    let pin = try RelayMachinePin(relayURL: #require(ready["relayUrl"] as? String),
                                                  machinePublicKey: #require(ready["machinePublicKey"] as? String))
                    let url = try #require(pin.clientURL)
                    endpoint = MachineEndpoint(host: try #require(url.host), port: try #require(url.port), relayPin: pin)
                } else {
                    let port = try #require(ready["hubPort"] as? Int)
                    try #require(port != 18765)
                    endpoint = mode == "direct-tls"
                        ? .secureDirect(host: "127.0.0.1", port: port, expectedPublicKey: ready["publicKey"] as? String)
                        : MachineEndpoint(host: "127.0.0.1", port: port,
                                          expectedPublicKey: mode == "no-auth" ? nil : ready["publicKey"] as? String)
                }
                store.start()
                store.addMachine(endpoint)
                await early?(fixture)
                try await until("the sessions on \(mode)") { sessions.keys.allSatisfy { fixture.row($0) != nil } }
                for harness in sessions.keys {
                    store.prepareComposer(machineID: fixture.machineID, sessionID: fixture.id(harness))
                }
                try await body(fixture)
            } catch {
                print("Composer fixture \(mode): \(String(describing: client.store.machines.first?.status)), \(sessions.keys.map { "\($0): \(String(describing: fixture.box($0)?.state))" })")
                await client.close()
                throw error
            }
            await client.close()
            _ = await process.stop(gracefulData: stop, graceTimeout: .seconds(12))
        } catch {
            print("Composer fixture log: \((try? String(contentsOf: log, encoding: .utf8))?.suffix(2000) ?? "")")
            _ = await process.stop(gracefulData: stop, graceTimeout: .seconds(12))
            throw error
        }
    }

    func ready(_ fixture: Fixture, _ harness: String) async throws {
        try await until("the message box of \(harness)") { fixture.box(harness)?.state == .ready }
    }

    // MARK: - One body for every harness

    private func sendsText(_ fixture: Fixture) async throws {
        for harness in ["claude", "codex", "agy", "opencode"] {
            try await ready(fixture, harness)
            #expect(await fixture.send("hello from the app\n  twice", to: harness), "\(harness)")
            #expect(fixture.rows(harness).last?.delivery.isAccepted == true, "\(harness)")
            #expect(fixture.box(harness)?.notice == nil)
            let frames = try await fixture.frames(harness)
            #expect(frames == ["composer": 1, "structured": 0, "typed": 0, "uploads": 0, "inserts": 0], "\(harness)")
        }
    }

    @Test(arguments: ["direct", "no-auth"])
    func oneBodySendsTextToEveryHarness(_ mode: String) async throws {
        try await exercise(mode) { fixture in
            try await sendsText(fixture)
            // Neither route may carry an image, whatever the daemon says about the session.
            for harness in fixture.sessions.keys {
                #expect(fixture.box(harness)?.takesImages == false)
                #expect(fixture.store.imageAttachmentBlock(machineID: fixture.machineID, sessionID: fixture.id(harness)) != nil)
            }
        }
    }

    // MARK: - A turn that runs

    func refused(_ code: ComposerRefusal, _ text: String, _ fixture: Fixture, _ harness: String) async {
        let before = fixture.rows(harness).count
        #expect(await !fixture.send(text, to: harness), "\(harness) \(code)")
        #expect(fixture.box(harness)?.notice == .refused(code), "\(harness)")
        if code == .tuiBusy, let clear = fixture.box(harness)?.clear {
            #expect(clear.phase == .offer)
            #expect(clear.sentence == ComposerCopy.computerDraft)
            #expect(fixture.box(harness)?.sentence == nil)
        } else {
            #expect(fixture.box(harness)?.sentence == ComposerCopy.sentence(code))
        }
        #expect(fixture.rows(harness).count == before, "The draft holds the text, so no row repeats it")
    }

    @Test func interactiveTextQueuesAndSendsWhenTheTurnEnds() async throws {
        try await exercise("direct") { fixture in
            try await ready(fixture, "claude")
            try await fixture.run("claude", "busy")
            #expect(await fixture.send("after the running turn", to: "claude"))
            #expect(fixture.rows("claude").last?.delivery == .composer(.accepted(.queued, turnID: nil)))
            try await ready(fixture, "agy")
            try await fixture.run("agy", "busy")
            // Its conversation began at the terminal. The refusal asks the list for it, and says so once.
            await refused(.bindingChanged, "during the turn", fixture, "agy")
            try await until("the conversation") { fixture.row("agy")?.harnessSessionId != nil }
            #expect(await fixture.send("during the turn", to: "agy"))
            #expect(fixture.rows("agy").last?.delivery == .composer(.accepted(.queued, turnID: nil)))

            for harness in ["agy", "claude"] {
                let before = try await fixture.run(harness, "stats")
                #expect(before["bytes"] as? String == "")
                try await fixture.run(harness, "idle")
                try await until("the queued message to start") {
                    fixture.rows(harness).last?.delivery.isAccepted == true
                }
                let after = try await fixture.run(harness, "stats")
                #expect(after["bytes"] as? String != "")
                #expect(after["composer"] as? Int == before["composer"] as? Int)
            }

            try await fixture.run("claude", "idle")
            try await fixture.run("claude", "hold")
            await refused(.promptUp, "while a prompt is up", fixture, "claude")
            try await fixture.run("claude", "release")
            try await fixture.run("claude", "idle")
            await refused(.shellText, " !ls", fixture, "claude")
            try await fixture.run("claude", "draft")
            await refused(.tuiBusy, "over a draft", fixture, "claude")
            #expect(try await fixture.frames("claude")["typed"] == 0)
        }
    }

    private func queues(_ fixture: Fixture) async throws {
        let harness = "opencode"
        try await ready(fixture, harness)
        try await fixture.run(harness, "busy")
        #expect(await fixture.send("first in the queue", to: harness))
        #expect(fixture.rows(harness).last?.delivery == .composer(.accepted(.queued, turnID: nil)))
        #expect(fixture.box(harness)?.state == .ready, "A queued message frees the box")
        try await fixture.run(harness, "idle")
        try await until("the queued message to start") { fixture.rows(harness).last?.delivery.isAccepted == true }

        try await fixture.run(harness, "busy")
        #expect(await fixture.send("waits too long", to: harness))
        try await fixture.run(harness, "expire")
        // Nobody touched the box since, so the text is back in it and no row repeats it.
        try await until("the queued message to expire") { fixture.draft(harness).text == "waits too long" }
        #expect(fixture.box(harness)?.notice == .refused(.queueExpired))
        #expect(!fixture.rows(harness).contains { $0.content == "waits too long" })

        #expect(await fixture.send("lost in the queue", to: harness))
        #expect(fixture.rows(harness).last?.delivery == .composer(.accepted(.queued, turnID: nil)))
        let sent = try await fixture.frames(harness)["composer"]
        try await fixture.run(harness, "close-child")
        try await until("the lost message") { fixture.rows(harness).last?.delivery == .composerLostWhileQueued }
        #expect(fixture.box(harness)?.state == .needsReconnect(ComposerCopy.lostWhileQueued))
        #expect(await !fixture.send("not before a reconnect", to: harness))
        // The connection comes back by itself, and still nothing goes out before the person says so.
        try await Task.sleep(for: .seconds(2))
        #expect(try await fixture.frames(harness)["composer"] == sent)
        #expect(fixture.box(harness)?.needsReconnect == true)
        fixture.store.reconnectComposer(machineID: fixture.machineID, sessionID: fixture.id(harness))
        try await ready(fixture, harness)
        #expect(try await fixture.frames(harness)["composer"] == sent)
        #expect(fixture.rows(harness).last?.delivery == .composerLostWhileQueued)
        // On signed Direct the daemon still sends that message itself (Q2), so the next one may wait for its turn.
        #expect(await fixture.send("after the reconnect", to: harness))
        let deadline = ContinuousClock.now.advanced(by: .seconds(30))
        while fixture.rows(harness).last?.delivery == .composer(.accepted(.queued, turnID: nil)),
              ContinuousClock.now < deadline {
            try await fixture.run(harness, "idle")
            try await Task.sleep(for: .milliseconds(300))
        }
        #expect(fixture.rows(harness).last?.delivery.isAccepted == true, "\(fixture.rows(harness).map(\.delivery))")
        #expect(try await fixture.frames(harness) == [
            "composer": (sent ?? 0) + 1, "structured": 0, "typed": 0, "uploads": 0, "inserts": 0])
    }

    @Test func aQueuedMessageGetsOneMoreOutcomeAndIsNeverSentAgain() async throws {
        try await exercise("direct") { try await queues($0) }
    }

    // MARK: - Which way in

    /// What v0.9.7 did with each session, against a daemon or hub that does not know the composer: its
    /// own frames, whole, and no others.
    private func sendsTheOlderWay(_ fixture: Fixture) async throws {
        for (harness, family) in [("claude", "typed"), ("opencode", "typed"), ("codex", "structured")] {
            try await until("the older box of \(harness)") {
                fixture.row(harness).map {
                    fixture.store.composerReadiness(machineID: fixture.machineID, session: $0).isReady
                } == true && fixture.box(harness) == nil
            }
            let row = try #require(fixture.row(harness))
            #expect(await fixture.send("as v0.9.7", to: harness), "\(harness)")
            var frames = try await fixture.frames(harness)
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while frames[family] == 0, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(30))
                frames = try await fixture.frames(harness)
            }
            #expect(frames == ["composer": 0, "structured": family == "structured" ? 1 : 0, "typed": family == "typed" ? 1 : 0,
                               "uploads": 0, "inserts": 0], "\(harness)")
            var expected: [String: Any] = ["id": UUID().uuidString, "timestamp": WireTimestamp.string(),
                                           "sessionId": fixture.id(harness), "content": "as v0.9.7"]
            if family == "typed" {
                expected["type"] = "user_input"
                expected["claudeSessionId"] = row.claudeSessionId
            } else {
                expected["type"] = "chat_submit_request"
                expected["seq"] = 1
                expected["binding"] = ["harness": "codex", "harnessSessionId": try #require(row.harnessSessionId)]
            }
            let arrived = try await fixture.arrived(harness)
            #expect(arrived.messages == [try Fixture.Arrived(expected)], "\(harness)")
            #expect(arrived.others.isSubset(of: ["auth_response", "hello", "ping", "pong", "session_list_request", "transcript_load_request"]),
                    "\(harness): \(arrived.others)")
        }
        #expect(await !fixture.send("still read-only", to: "agy"))
        #expect(try await fixture.frames("agy").values.allSatisfy { $0 == 0 })
    }

    @Test func anOlderDaemonIsReachedAsBefore() async throws {
        try await exercise("direct", ["old-sessions"]) { try await sendsTheOlderWay($0) }
    }

    /// The session is on the list and its own `hello_ack` is still on its way: nothing may go out yet,
    /// whatever the hub's age says.
    private func waitsForTheSession(_ fixture: Fixture, composer: Bool) async throws {
        try await until("the box of a listed session") { fixture.box("claude")?.state == .connecting }
        for harness in ["claude", "codex", "opencode"] {
            #expect(fixture.box(harness)?.sentence == ComposerCopy.connecting, "\(harness)")
            #expect(await !fixture.send("too early", to: harness))
            await fixture.stage(try Self.image("fixture.png"), .png, on: harness)
            #expect(fixture.box(harness)?.image != .ready)
            await fixture.store.dismissImageAttachment(machineID: fixture.machineID, sessionID: fixture.id(harness))
        }
        try await Task.sleep(for: .milliseconds(300))
        for harness in ["claude", "codex", "opencode"] {
            for place in ["session", "hub"] {
                let arrived = try await fixture.arrived(at: place, harness)
                #expect(arrived.messages.isEmpty, "\(harness) at the \(place)")
                #expect(!arrived.others.contains { $0.hasPrefix("image_") }, "\(harness) at the \(place)")
            }
        }
        for harness in ["claude", "codex", "opencode"] { try await fixture.run(harness, "release-acks") }
        for harness in ["claude", "codex", "opencode"] {
            // A signed connection that heard no `hello_ack` in time has started over, after a pause.
            try await until("the chosen way of \(harness)", seconds: 60) {
                fixture.row(harness).map { fixture.store.nativeChatAvailable(machineID: fixture.machineID, session: $0) } == true
            }
            #expect((fixture.box(harness) != nil) == composer, "\(harness)")
            // The same image that found no way before the `hello_ack` finds one after it.
            if composer {
                await fixture.stage(try Self.image("fixture.png"), .png, on: harness)
                #expect(fixture.box(harness)?.image == .ready, "\(harness): \(fixture.image(harness))")
                await fixture.store.removeImageFromDraft(machineID: fixture.machineID, sessionID: fixture.id(harness))
            }
            #expect(await fixture.send("now", to: harness), "\(harness)")
        }
        try await Task.sleep(for: .milliseconds(300))
        for (harness, older) in [("claude", "user_input"), ("codex", "chat_submit_request"), ("opencode", "user_input")] {
            let types = try await fixture.arrived(harness).messages.map(\.type)
            #expect(types == [composer ? "composer_submit_request" : older], "\(harness)")
        }
    }

    @Test(arguments: [true, false]) func nothingGoesOutBeforeTheSessionSaidHow(_ composer: Bool) async throws {
        try await exercise("direct-tls", ["held-acks", "native-images"] + (composer ? [] : ["old-sessions"])) { try await waitsForTheSession($0, composer: composer) }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"), arguments: [true, false])
    func nothingGoesOutBeforeTheSessionSaidHowOnTheRelay(_ composer: Bool) async throws {
        try await exercise("relay", ["held-acks", "native-images"] + (composer ? [] : ["old-hub"])) {
            try await waitsForTheSession($0, composer: composer)
        }
    }

    @Test func theChosenWayHoldsUntilTheSocketCloses() async throws {
        try await exercise("direct", early: { fixture in
            // Nothing has said yet how any session is reached.
            for harness in fixture.sessions.keys {
                #expect(await !fixture.store.sendChat(machineID: fixture.machineID, sessionId: fixture.id(harness), content: "early"))
            }
        }) { fixture in
            for harness in ["claude", "codex", "agy", "opencode"] {
                try await ready(fixture, harness)
                #expect(try await fixture.frames(harness).values.allSatisfy { $0 == 0 }, "\(harness) before its Hello")
                for change in ["no-input", "no-composer"] {
                    try await fixture.run(harness, change)
                    try await until("\(change) of \(harness)") { fixture.box(harness)?.state == .unavailable }
                    #expect(await !fixture.send("\(change)", to: harness))
                    #expect(try await fixture.frames(harness).values.allSatisfy { $0 == 0 }, "\(harness) \(change)")
                }
                try await fixture.run(harness, "composer")
                try await ready(fixture, harness)
                // An ack that no longer lists the capability changes nothing on this socket.
                try await fixture.run(harness, "no-capability")
                try await Task.sleep(for: .milliseconds(150))
                #expect(fixture.box(harness) != nil)
                #expect(await fixture.send("still the composer", to: harness), "\(harness)")
                try await fixture.run(harness, "forget")
                await refused(.unavailable, "nobody is attached", fixture, harness)
                let frames = try await fixture.frames(harness)
                #expect(frames == ["composer": 2, "structured": 0, "typed": 0, "uploads": 0, "inserts": 0], "\(harness)")
            }
        }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func anOlderHubKeepsTheOlderWayInFrontOfANewSession() async throws {
        try await exercise("relay", ["old-hub", "native-images"]) { fixture in
            try await until("the older box") {
                fixture.row("claude").map { fixture.store.nativeChatAvailable(machineID: fixture.machineID, session: $0) } == true
            }
            #expect(fixture.box("claude") == nil)
            #expect(await fixture.send("behind an older hub", to: "claude"))
            await fixture.stage(try Self.image("fixture.png"), .png, on: "claude")
            #expect(fixture.box("claude") == nil)
            var frames = try await fixture.frames("claude")
            let deadline = ContinuousClock.now.advanced(by: .seconds(5))
            while frames["typed"] == 0, ContinuousClock.now < deadline { frames = try await fixture.frames("claude") }
            #expect(frames == ["composer": 0, "structured": 0, "typed": 1, "uploads": 0, "inserts": 0])
        }
    }

    // MARK: - Images

    static func image(_ name: String) throws -> Data {
        try Data(contentsOf: FixtureConformanceTests.fixtures.deletingLastPathComponent().appendingPathComponent("image-staging/\(name)"))
    }

    /// Noise, so that the upload takes many chunks.
    static func largeImage(side: Int = 1100) throws -> Data {
        var generator = SystemRandomNumberGenerator()
        var pixels = (0..<side * side).map { _ in UInt32.random(in: .min ... .max, using: &generator) | 0xFF00_0000 }
        let output = NSMutableData()
        try pixels.withUnsafeMutableBytes { bytes in
            let context = try #require(CGContext(data: bytes.baseAddress, width: side, height: side, bitsPerComponent: 8,
                bytesPerRow: side * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
            let image = try #require(context.makeImage())
            let destination = try #require(CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil))
            CGImageDestinationAddImage(destination, image, nil)
            try #require(CGImageDestinationFinalize(destination))
        }
        return output as Data
    }

    /// How many image files the harness was given.
    func imagesTaken(_ fixture: Fixture, _ harness: String) async throws -> Int {
        let stats = try await fixture.run(harness, "stats")
        let typed = (stats["bytes"] as? String ?? "").components(separatedBy: " @\"").count - 1
        let turns = stats["turns"] as? [[String: Any]] ?? []
        return typed + turns.flatMap { $0["input"] as? [[String: Any]] ?? [] }.count { $0["type"] as? String == "localImage" }
    }

    private func sendsImages(_ fixture: Fixture) async throws {
        for (harness, name, type) in [("claude", "fixture.png", UTType.png), ("codex", "fixture.jpg", UTType.jpeg)] {
            try await ready(fixture, harness)
            #expect(fixture.box(harness)?.takesImages == true, "\(harness)")
            await fixture.stage(try Self.image(name), type, on: harness)
            try #require(fixture.box(harness)?.image == .ready, "The image of \(harness) is not ready: \(fixture.image(harness))")
            #expect(try await imagesTaken(fixture, harness) == 0)

            // A refusal gives the image back, and the same tap takes both along later.
            try await fixture.run(harness, "hold")
            await refused(.promptUp, "look at this", fixture, harness)
            #expect(fixture.box(harness)?.image == .ready)
            #expect(try await imagesTaken(fixture, harness) == 0)
            try await fixture.run(harness, "release")
            try await fixture.run(harness, "idle")

            #expect(await fixture.send("look at this", to: harness), "\(harness) \(String(describing: fixture.box(harness)?.notice))")
            #expect(fixture.rows(harness).last?.delivery.isAccepted == true)
            try await until("the chip to go") { fixture.box(harness)?.image == ComposerImage.none }
            #expect(try await imagesTaken(fixture, harness) == 1, "\(harness)")
            var frames = try await fixture.frames(harness)
            #expect(frames.removeValue(forKey: "uploads") ?? 0 > 0)
            #expect(frames == ["composer": 2, "structured": 0, "typed": 0, "inserts": 0], "\(harness)")
            // One request names the text and the image: the refused one, and then the same again.
            let requests = try await fixture.arrived(harness).messages
            #expect(requests.map(\.content) == ["look at this", "look at this"], "\(harness)")
            let named = requests.map(\.attachments)
            #expect(named.count == 2 && named[0].count == 1 && named[0] == named[1], "\(harness)")
        }
        try await ready(fixture, "agy")
        #expect(fixture.box("agy")?.takesImages == false)
        await fixture.stage(try Self.image("fixture.png"), .png, on: "agy")
        #expect(try await fixture.frames("agy")["uploads"] == 0)
    }

    @Test func anImageGoesOutWithItsTextOnceOnSignedWSS() async throws {
        try await exercise("direct-tls", ["native-images"]) { fixture in
            try await sendsImages(fixture)
            // An image that is on its way holds the message back, and never lets the text go alone.
            try await fixture.run("claude", "idle")
            let large = try Self.largeImage(), before = try await fixture.frames("claude")["composer"]
            let upload = Task { await fixture.stage(large, .png, on: "claude") }
            try await until("the upload") { if case .uploading(1..., _) = fixture.box("claude")?.image { true } else { false } }
            #expect(await !fixture.store.sendChat(machineID: fixture.machineID, sessionId: fixture.id("claude"), content: "too early"))
            #expect(fixture.box("claude")?.notice == .imageNotReady)
            #expect(try await fixture.frames("claude")["composer"] == before)
            // The conversation goes on elsewhere: the chip belongs to the connection that ends here.
            try await fixture.run("claude", "close-child")
            await upload.value
            try await until("the expired chip", state: { fixture.image("claude") }) { fixture.box("claude")?.image == .expired }
            #expect(await !fixture.store.sendChat(machineID: fixture.machineID, sessionId: fixture.id("claude"), content: "alone"))
            try await ready(fixture, "claude")
            #expect(fixture.box("claude")?.image == .expired)
            #expect(await !fixture.send("alone", to: "claude"))
            #expect(try await fixture.frames("claude")["composer"] == before)
        }
    }

    /// The control itself, on the views that people use. With the setting on it is there.
    private func showsPicker(_ fixture: Fixture, _ harness: String, on: Bool) async throws {
        try await ready(fixture, harness)
        for surface in LiveSurface.Kind.allCases {
            let view = LiveSurface.render(fixture, harness, surface)
            defer { view.close() }
            try await view.settle()
            let pickers = view.elements.filter { $0.text.localizedCaseInsensitiveContains("attach") }.map(\.text)
            #expect(pickers.count == (on ? 1 : 0), "\(harness) on \(surface): \(pickers)")
            // The box itself is there, so an absent picker says something.
            #expect(view.elements.contains { $0.role == NSAccessibility.Role.textField.rawValue || $0.role == NSAccessibility.Role.textArea.rawValue })
        }
    }

    @Test(arguments: [true, false]) func theOwnersSettingDecidesAboutThePicker(_ on: Bool) async throws {
        try await exercise("direct-tls", on ? ["native-images"] : []) { fixture in
            for harness in ["claude", "codex", "opencode"] { try await showsPicker(fixture, harness, on: on) }
            try await showsPicker(fixture, "agy", on: false)
        }
    }

    // MARK: - The relay

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func theRelayCarriesTextAndLosesNothingSilently() async throws {
        try await exercise("relay") { fixture in
            try await sendsText(fixture)
            for harness in ["claude", "codex", "agy", "opencode"] { try await showsPicker(fixture, harness, on: false) }
            try await queues(fixture)
        }
    }

    /// The sessions know the composer, but their hub does not: the relay needs both.
    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func anOlderHubKeepsTheOlderWayOnTheRelay() async throws {
        try await exercise("relay", ["old-hub"]) { try await sendsTheOlderWay($0) }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func theRelayCarriesImagesAndExpiresTheirChips() async throws {
        try await exercise("relay", ["native-images"]) { fixture in
            try await sendsImages(fixture)
            #expect(fixture.store.paneTransportPolicy.reason(viaRelay: true, needs: .fileDownload) == PaneTransportPolicy.relayBlockedReason)
            try await showsPicker(fixture, "claude", on: true)
            let blocked = MachineStore.PaneStart.blocked(PaneTransportPolicy.relayBlockedReason)
            #expect(fixture.store.openTerminal(machineID: fixture.machineID, sessionID: fixture.id("claude")) == .blocked(.machineOutdated))
            #expect(fixture.store.beginFileDownload(machineID: fixture.machineID, sessionID: fixture.id("claude"), path: "README.md") == blocked)
            #expect(fixture.store.fileDownload(machineID: fixture.machineID, sessionID: fixture.id("claude")) == nil)
            try await Task.sleep(for: .milliseconds(300))
            for place in ["hub", "session"] {
                let types = try await fixture.arrived(at: place, "claude").others
                #expect(!types.contains { $0.hasPrefix("file_fetch_") || $0.hasPrefix("session_terminal_") }, "\(types)")
            }
            #expect(fixture.box("claude")?.state == .ready, "A refused frame would have ended the channel")

            // The channel ends during an upload, and then with a staged chip.
            let large = try Self.largeImage()
            for staged in [false, true] {
                try await ready(fixture, "codex")
                try await until("a free chip") { fixture.box("codex")?.image != .ready }
                let before = try await fixture.frames("codex")
                let image = staged ? try Self.image("fixture.png") : large
                let upload = Task { await fixture.stage(image, .png, on: "codex") }
                if staged {
                    await upload.value
                    try #require(fixture.box("codex")?.image == .ready, "\(fixture.image("codex"))")
                } else {
                    try await until("the upload", state: { fixture.image("codex") }) { if case .uploading(1..., _) = fixture.box("codex")?.image { true } else { false } }
                }
                try await fixture.run("codex", "close-child")
                await upload.value
                try await until("the expired chip", state: { fixture.image("codex") }) { fixture.box("codex")?.image == .expired }
                let lost = try await fixture.frames("codex")
                #expect(lost["composer"] == before["composer"])
                if fixture.box("codex")?.needsReconnect == true {
                    Issue.record("An upload alone leaves nothing unknown about a message")
                }
                try await until("the channel to come back", seconds: 30) {
                    fixture.store.prepareComposer(machineID: fixture.machineID, sessionID: fixture.id("codex"))
                    return fixture.box("codex")?.state == .ready
                }
                #expect(fixture.box("codex")?.image == .expired)
                #expect(await !fixture.send("alone", to: "codex"))
                try await Task.sleep(for: .milliseconds(500))
                #expect(try await fixture.frames("codex") == lost, "Nothing is uploaded or sent again")
            }
        }
    }
    // MARK: - Clear the computer draft (#2008)

    private func exerciseClearFlow(_ fixture: Fixture, withImage: Bool) async throws {
        let harness = "claude", store = fixture.store, draft = fixture.draft(harness)
        try await ready(fixture, harness)
        if withImage {
            await fixture.stage(try Self.image("fixture.png"), .png, on: harness)
            try #require(fixture.box(harness)?.image == .ready, "Image not ready: \(fixture.image(harness))")
        }
        try await fixture.run(harness, "rest")
        try await fixture.run(harness, "draft")
        draft.text = "Message from the app"
        let view = LiveSurface.render(fixture, harness, .session)
        defer { view.close() }
        try await view.settle()

        // Send is refused with tui_busy -> inline clear offer appears above the box; draft and image stay.
        try await view.press("Send message")
        try await until("the clear offer") { fixture.box(harness)?.clear?.phase == .offer }
        try await view.settle()
        let offerID = try #require(fixture.box(harness)?.clear?.id)
        #expect(view.shows(ComposerCopy.computerDraft))
        #expect(view.element(ComposerCopy.clearAction) != nil)
        #expect(view.element(ComposerCopy.closeAction) != nil)
        #expect(draft.text == "Message from the app")
        if withImage { #expect(fixture.box(harness)?.image == .ready) }

        // Keep cancels the view-local question without changing store phase or sending any clear request.
        try await view.press(ComposerCopy.clearAction)
        #expect(fixture.box(harness)?.clear?.phase == .offer)
        #expect(view.shows(ComposerCopy.clearConfirm))
        try await view.press(ComposerCopy.keepAction)
        #expect(view.shows(ComposerCopy.computerDraft))
        #expect(try await fixture.arrived(harness).messages.filter { $0.type == "composer_clear_request" }.isEmpty)

        // Hold the clear result so two quick taps and a blocked Send are tested against a live in-flight request.
        try await fixture.run(harness, "hold-clear")
        try await view.press(ComposerCopy.clearAction)
        try view.pressNow(ComposerCopy.clearConfirmAction)
        // A second immediate confirm with the same or stale notice id sends nothing more.
        store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: offerID)
        try await until("the waiting state") { fixture.box(harness)?.clear?.phase == .waiting }
        try await view.settle()
        #expect(view.shows(ComposerCopy.clearingComputerDraft))
        #expect(view.element(ComposerCopy.clearConfirmAction) == nil)
        #expect(view.element(ComposerCopy.keepAction) == nil)
        #expect(view.element("Send message")?.isEnabled == false)

        // Releasing the clear result clears the line, keeps draft & image, and sends nothing by itself.
        try await fixture.run(harness, "release-clear")
        try await until("cleared") { fixture.box(harness)?.clear == nil }
        try await view.settle()
        #expect(!view.shows(ComposerCopy.computerDraft))
        #expect(!view.shows(ComposerCopy.clearingComputerDraft))
        #expect(draft.text == "Message from the app")
        if withImage { #expect(fixture.box(harness)?.image == .ready) }
        try await Task.sleep(for: .milliseconds(300))
        let afterClear = try await fixture.arrived(harness).messages
        #expect(afterClear.filter { $0.type == "composer_clear_request" }.count == 1)
        #expect(afterClear.filter { $0.type == "composer_submit_request" }.count == 1, "Nothing is sent by itself")
        let bytesAfterClear = try await fixture.run(harness, "stats")["bytes"] as? String ?? ""
        #expect(bytesAfterClear.contains("\u{0003}"), "Ctrl-C cleared the terminal draft")

        // The person taps Send again -> accepted once, with the same text (and image).
        try await view.press("Send message")
        try await until("accepted after clear") {
            fixture.rows(harness).last?.delivery.isAccepted == true && draft.isEmpty
        }
        let finalMessages = try await fixture.arrived(harness).messages
        let submits = finalMessages.filter { $0.type == "composer_submit_request" }
        #expect(submits.map(\.content) == ["Message from the app", "Message from the app"])
        if withImage {
            #expect(submits.allSatisfy { $0.attachments.count == 1 } && submits[0].attachments == submits[1].attachments)
            #expect(try await imagesTaken(fixture, harness) == 1)
        }
    }

    @Test func composerClearDirectWithImageAndSingleSend() async throws {
        try await exercise("direct-tls", ["native-images"]) { fixture in
            try await exerciseClearFlow(fixture, withImage: true)
        }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func composerClearRelayWithImageAndSingleSend() async throws {
        try await exercise("relay", ["native-images"]) { fixture in
            try await exerciseClearFlow(fixture, withImage: true)
        }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func composerClearHubWithoutCapabilityGetsNoClearRequest() async throws {
        try await exercise("relay", ["no-clear-hub"]) { fixture in
            let harness = "claude", store = fixture.store
            try await ready(fixture, harness)
            try await fixture.run(harness, "idle")
            try await fixture.run(harness, "draft")
            #expect(await !fixture.send("blocked without hub clear", to: harness))
            #expect(fixture.box(harness)?.clear == nil)
            #expect(fixture.box(harness)?.sentence == ComposerCopy.sentence(.tuiBusy))
            store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: UUID())
            try await Task.sleep(for: .milliseconds(250))
            for place in ["hub", "session"] {
                let clears = try await fixture.arrived(at: place, harness).messages.filter {
                    $0.type == "composer_clear_request"
                }
                #expect(clears.isEmpty, "No clear request at \(place)")
            }
        }
    }

    @Test func composerClearSessionWithoutCapabilityKeepsExistingSentence() async throws {
        try await exercise("direct", ["no-clear-session"]) { fixture in
            let harness = "claude"
            try await ready(fixture, harness)
            try await fixture.run(harness, "idle")
            try await fixture.run(harness, "draft")
            #expect(await !fixture.send("blocked without session clear", to: harness))
            #expect(fixture.box(harness)?.clear == nil)
            #expect(fixture.box(harness)?.sentence == ComposerCopy.sentence(.tuiBusy))
        }
    }

    @Test func composerClearAttachmentChangeRejectsQueuedWrite() async throws {
        try await exercise("direct") { fixture in
            let harness = "claude", store = fixture.store
            try await ready(fixture, harness)
            let machine = try #require(store.machines.first)
            let endpoint = try #require(store.composerEndpoint(for: fixture.key(harness), machine: machine))
            let connection = try #require(store.connections[endpoint])
            let route = try #require(store.currentComposerRoute(endpoint, machine: machine))
            let oldAttachment = try #require(route.attachments[fixture.id(harness)])
            let binding = try #require(oldAttachment.sendBinding)
            let socket = route.controller.socket

            // Reattaching the same session and binding gives it a new attachment ID.
            try await fixture.run(harness, "reattach")
            try await until("fresh attachment id") {
                store.currentComposerRoute(endpoint, machine: machine)?.attachments[fixture.id(harness)]?.id != oldAttachment.id
            }
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(),
                                    sessionId: fixture.id(harness))
            let request = ComposerClearRequest(header: header, sequence: 1, binding: binding)
            let frame = try ComposerClearFrame.request(request).encode()
            let staleSubmission = UnifiedComposerController.ClearSubmission(
                request: request, frame: frame, attachmentID: oldAttachment.id, permit: StructuredChatSendPermit())
            let staleResult = await connection.sendComposerClear(staleSubmission, socket: socket)
            #expect(staleResult == .notInvoked)
            try await Task.sleep(for: .milliseconds(200))
            let clears = try await fixture.arrived(harness).messages.filter { $0.type == "composer_clear_request" }
            #expect(clears.isEmpty, "Replacement attachment must not receive a clear bound to the old attachment")
        }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func composerClearRelayAttachmentChangeWhileQueuedWritesNothing() async throws {
        actor RelayPause {
            private(set) var entered = false
            private var released = false
            private var waiter: CheckedContinuation<Void, Never>?

            func hold() async {
                guard !entered, !released else { return }
                entered = true
                await withCheckedContinuation { waiter = $0 }
            }

            func release() {
                released = true
                waiter?.resume()
                waiter = nil
            }
        }

        try await exercise("relay") { fixture in
            let harness = "claude", store = fixture.store
            try await ready(fixture, harness)
            let machine = try #require(store.machines.first)
            let endpoint = try #require(store.composerEndpoint(for: fixture.key(harness), machine: machine))
            let connection = try #require(store.connections[endpoint])
            let route = try #require(store.currentComposerRoute(endpoint, machine: machine))
            let oldAttachment = try #require(route.attachments[fixture.id(harness)])
            let binding = try #require(oldAttachment.sendBinding)
            let socket = route.controller.socket

            let pause = RelayPause()
            await connection.ownedSetBeforeRelayWrite { data in
                guard let frame = try? ComposerClearFrame.decode(data), case .request = frame else { return }
                await pause.hold()
            }
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(),
                                    sessionId: fixture.id(harness))
            let request = ComposerClearRequest(header: header, sequence: 1, binding: binding)
            let frame = try ComposerClearFrame.request(request).encode()
            let submission = UnifiedComposerController.ClearSubmission(
                request: request, frame: frame, attachmentID: oldAttachment.id, permit: StructuredChatSendPermit())
            let sendTask = Task { await connection.sendComposerClear(submission, socket: socket) }
            do {
                let deadline = ContinuousClock.now.advanced(by: .seconds(10))
                while await !pause.entered, ContinuousClock.now < deadline {
                    try await Task.sleep(for: .milliseconds(20))
                }
                try #require(await pause.entered, "Clear never reached the Relay write queue")
                // Replace the attachment on the live Relay channel while the clear is held in the queue.
                try await fixture.run(harness, "reattach")
                try await until("fresh attachment id on relay") {
                    store.currentComposerRoute(endpoint, machine: machine)?.attachments[fixture.id(harness)]?.id != oldAttachment.id
                }
                await pause.release()
                await connection.ownedSetBeforeRelayWrite(nil)
                let result = await sendTask.value
                #expect(result == .notInvoked)
                try await Task.sleep(for: .milliseconds(200))
                for place in ["hub", "session"] {
                    let clears = try await fixture.arrived(at: place, harness).messages.filter {
                        $0.type == "composer_clear_request"
                    }
                    #expect(clears.isEmpty, "Queued Relay clear must not reach \(place) after attachment replacement")
                }
            } catch {
                await pause.release()
                await connection.ownedSetBeforeRelayWrite(nil)
                _ = await sendTask.value
                throw error
            }
        }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func composerClearDisconnectShowsCloseOnlyAndClearsOnReattachSendOrForget() async throws {
        try await exercise("relay") { fixture in
            let harness = "claude", store = fixture.store
            let machineEndpoint = try #require(store.machines.first?.endpoint)
            try await ready(fixture, harness)
            try await fixture.run(harness, "draft")

            @MainActor func enterDisconnectedUncertain() async throws -> ComposerClearPresentation {
                #expect(await !fixture.send("blocked", to: harness))
                let offer = try #require(fixture.box(harness)?.clear)
                #expect(offer.phase == .offer)
                try await fixture.run(harness, "hold-clear")
                store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: offer.id)
                try await until("clear waiting") { fixture.box(harness)?.clear?.phase == .waiting }
                try await fixture.run(harness, "close-child")
                try await until("disconnected uncertain") {
                    fixture.box(harness)?.clear?.phase == .finished(.uncertain)
                }
                let clear = try #require(fixture.box(harness)?.clear)
                #expect(clear.sentence == ComposerCopy.sentence(.uncertain))
                #expect(!clear.canRetry, "Disconnected uncertain offers only Close")
                // Confirming it sends nothing.
                store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: clear.id)
                return clear
            }

            // 1. Disappears when closed.
            let first = try await enterDisconnectedUncertain()
            store.closeClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: first.id)
            #expect(fixture.box(harness)?.clear == nil)

            // Reattach session for next check.
            try await until("reattached after close") {
                store.prepareComposer(machineID: fixture.machineID, sessionID: fixture.id(harness))
                return fixture.box(harness)?.state == .ready
            }

            // 2. Disappears when the session is attached again.
            _ = try await enterDisconnectedUncertain()
            try await until("cleared on reattach") {
                store.prepareComposer(machineID: fixture.machineID, sessionID: fixture.id(harness))
                return fixture.box(harness)?.state == .ready && fixture.box(harness)?.clear == nil
            }

            // 3. Disappears on Send (even while disconnected).
            _ = try await enterDisconnectedUncertain()
            #expect(await !fixture.send("send clears disconnected notice", to: harness))
            #expect(fixture.box(harness)?.clear == nil)
            try await until("reattached after send") {
                store.prepareComposer(machineID: fixture.machineID, sessionID: fixture.id(harness))
                return fixture.box(harness)?.state == .ready
            }

            // 4. Purged on Forget while the line is still present, before any reattachment.
            _ = try await enterDisconnectedUncertain()
            #expect(fixture.box(harness)?.clear?.phase == .finished(.uncertain))
            #expect(store.removeMachine(machineEndpoint))
            #expect(store.composerClearStates.isEmpty, "Forget purges the disconnected line immediately")
            store.addMachine(machineEndpoint)
            try await until("sessions back after re-add") { fixture.row(harness) != nil }
            #expect(fixture.box(harness)?.clear == nil, "Disconnected line stays gone before reattachment")
        }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func composerClearExcludesOnlyOwnSessionWhileSiblingsSendAcrossPaths() async throws {
        try await exercise("relay", ["old-codex"]) { fixture in
            let store = fixture.store
            try await ready(fixture, "claude")
            try await ready(fixture, "opencode")
            try await until("older codex ready") {
                fixture.row("codex").map { store.nativeChatAvailable(machineID: fixture.machineID, session: $0) } == true
            }
            #expect(fixture.box("codex") == nil, "codex runs on the older path on the same Relay socket")

            try await fixture.run("claude", "rest")
            try await fixture.run("claude", "draft")
            #expect(await !fixture.send("blocked on claude", to: "claude"))
            let offer = try #require(fixture.box("claude")?.clear)
            try await fixture.run("claude", "hold-clear")
            store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id("claude"), noticeID: offer.id)
            try await until("claude clear waiting") { fixture.box("claude")?.clear?.phase == .waiting }

            // 1. Clearing session itself keeps its waiting line with Send off, and a refused send leaves no stale notice.
            let claudeRow = try #require(fixture.row("claude"))
            #expect(!store.nativeChatAvailable(machineID: fixture.machineID, session: claudeRow))
            #expect(fixture.box("claude")?.allowsSend("retry") == false)
            #expect(await !fixture.send("attempted during wait", to: "claude"))
            #expect(fixture.box("claude")?.clear?.phase == .waiting)

            // 2. Another unified session on the same Relay socket stays ready and sends as always.
            let opencodeRow = try #require(fixture.row("opencode"))
            #expect(store.nativeChatAvailable(machineID: fixture.machineID, session: opencodeRow))
            #expect(fixture.box("opencode")?.state == .ready)
            #expect(fixture.box("opencode")?.allowsSend("hi") == true)
            fixture.draft("opencode").text = "hi"
            let board = LiveSurface.render(fixture, "opencode", .board)
            defer { board.close() }
            try await board.settle()
            #expect(board.element("Send")?.isEnabled == true)
            #expect(await fixture.send("sibling unified while clearing", to: "opencode"))
            #expect(fixture.rows("opencode").last?.delivery.isAccepted == true)

            // 3. An older-path session on the same Relay socket also sends as always.
            let codexRow = try #require(fixture.row("codex"))
            #expect(store.nativeChatAvailable(machineID: fixture.machineID, session: codexRow))
            #expect(await fixture.send("sibling legacy while clearing", to: "codex"))
            try await until("codex legacy accepted") { fixture.rows("codex").last?.delivery.isAccepted == true }
            #expect(try await fixture.frames("codex")["structured"] == 1)
            #expect(store.latestOperationError == nil)

            // 4. After cleared, claude has neither clear line nor stale notice.
            try await fixture.run("claude", "release-clear")
            try await until("claude cleared cleanly") { fixture.box("claude")?.clear == nil }
            #expect(fixture.box("claude")?.notice == nil)
            #expect(fixture.box("claude")?.sentence == nil)

            // 5. While a message of claude is on its way, claude offers and confirms no clear.
            try await fixture.run("claude", "hold-results")
            let inFlight = Task { await fixture.send("in-flight message", to: "claude") }
            try await until("claude sending") { fixture.box("claude")?.state == .sending }
            #expect(fixture.box("claude")?.clear == nil)
            store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id("claude"), noticeID: offer.id)
            try await fixture.run("claude", "release-results")
            #expect(await inFlight.value)
            let clearRequests = try await fixture.arrived("claude").messages.filter { $0.type == "composer_clear_request" }
            #expect(clearRequests.count == 1)
        }
    }

    @Test func composerClearRealDaemonRefusalsShowRetryableSentences() async throws {
        try await exercise("direct") { fixture in
            let harness = "claude", store = fixture.store
            try await ready(fixture, harness)
            try await fixture.run(harness, "draft")
            #expect(await !fixture.send("first", to: harness))
            let offer1 = try #require(fixture.box(harness)?.clear)
            #expect(offer1.phase == .offer)

            // Before the agent has reported rest, daemon returns busy (retryable).
            store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: offer1.id)
            try await until("busy refusal") {
                fixture.box(harness)?.clear?.phase == .finished(.refused(.busy))
            }
            let busyNotice = try #require(fixture.box(harness)?.clear)
            #expect(busyNotice.sentence == ComposerCopy.sentence(.refused(.busy)))
            #expect(busyNotice.canRetry == true)
            #expect(busyNotice.id != offer1.id)

            // Once resting, a prompt comes up before the user confirms -> daemon returns prompt_up (retryable).
            try await fixture.run(harness, "rest")
            try await fixture.run(harness, "hold")
            store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: busyNotice.id)
            try await until("prompt_up refusal") {
                fixture.box(harness)?.clear?.phase == .finished(.refused(.promptUp))
            }
            let promptNotice = try #require(fixture.box(harness)?.clear)
            #expect(promptNotice.sentence == ComposerCopy.sentence(.refused(.promptUp)))
            #expect(promptNotice.canRetry == true)

            // Releasing the prompt lets Clear succeed, then an immediate second draft hits too_soon (retryable).
            try await fixture.run(harness, "release")
            store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: promptNotice.id)
            try await until("cleared after prompt released") { fixture.box(harness)?.clear == nil }

            try await fixture.run(harness, "draft")
            #expect(await !fixture.send("second", to: harness))
            let offer2 = try #require(fixture.box(harness)?.clear)
            store.confirmClearComputerDraft(machineID: fixture.machineID, sessionID: fixture.id(harness), noticeID: offer2.id)
            try await until("too_soon refusal") {
                fixture.box(harness)?.clear?.phase == .finished(.refused(.tooSoon))
            }
            #expect(fixture.box(harness)?.clear?.sentence == ComposerCopy.sentence(.refused(.tooSoon)))
            #expect(fixture.box(harness)?.clear?.canRetry == true)
        }
    }

    @Test(.enabled(if: relayRuns, "Runs the private Worker and the real encrypted route"))
    func composerClearTerminalOnlyConnectionNeverSendsOrReceives() async throws {
        try await exercise("relay") { fixture in
            let harness = "claude"
            try await ready(fixture, harness)
            let relay = try #require(fixture.store.machines.first?.endpoint)
            let pin = try #require(relay.relayPin)
            let url = try #require(pin.clientURL)
            let sessionID = fixture.id(harness)
            let binding = ComposerBinding(harness: harness, harnessSessionID: fixture.row(harness)?.harnessSessionId)
            let machineID = fixture.store.machines.first?.durableMachineID
            // Release the store's relay slot so the terminal-only connection owns the channel.
            await fixture.store.suspendForegroundConnectionsAndDrain()

            let events = TerminalOnlyClearEvents()
            let config = RemiConnectionConfiguration.terminalPictures(
                over: pin, url: url, clientVersion: "test", clientId: UUID().uuidString.lowercased(),
                expectedMachineID: machineID)
            let connection = RemiConnection(
                configuration: config, identity: fixture.identity,
                stateHandler: { _ in },
                eventHandler: { event in Task { @MainActor in events.record(event) } })
            await connection.start()
            do {
                try await until("terminal-only admission") { events.admittedSocket != nil }
                let socket = try #require(events.admittedSocket)
                let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(),
                                        sessionId: sessionID)
                let request = ComposerClearRequest(header: header, sequence: 1, binding: binding)
                let frame = try ComposerClearFrame.request(request).encode()
                let submission = UnifiedComposerController.ClearSubmission(
                    request: request, frame: frame, attachmentID: UUID(), permit: StructuredChatSendPermit())
                let sendResult = await connection.sendComposerClear(submission, socket: socket)
                #expect(sendResult == .notInvoked)
                // Also deliver a real valid composer_clear_result over the relay to verify inbound drop.
                let pushed = try await fixture.run(harness, "push-clear-result")
                #expect((pushed["sent"] as? Int ?? 0) >= 1, "Hub must queue composer_clear_result to the peer")
                try await Task.sleep(for: .milliseconds(300))
                for place in ["hub", "session"] {
                    let clears = try await fixture.arrived(at: place, harness).messages.filter {
                        $0.type == "composer_clear_request"
                    }
                    #expect(clears.isEmpty, "Terminal-only connection must not send clear to \(place)")
                }
                #expect(!events.sawClearResult, "Terminal-only connection must drop inbound composer_clear_result")
            } catch {
                await connection.stop(retire: true)
                throw error
            }
            await connection.stop(retire: true)
        }
    }
}

@MainActor private final class TerminalOnlyClearEvents {
    var admittedSocket: UUID?
    var sawClearResult = false

    func record(_ event: RemiInboundEvent) {
        switch event {
        case .composerAdmission(let socket, _, _): admittedSocket = socket
        case .composerClearResult: sawClearResult = true
        default: break
        }
    }
}
#endif
