#if os(macOS) && DEBUG
import AppKit
import CoreGraphics
import Foundation
import ImageIO
import SwiftUI
import Testing
import UniformTypeIdentifiers
@testable import RemiKit
@testable import RemiUI

// MARK: - Helpers

private enum OwnImageTestArtwork {
    static func solidPNG(
        red: CGFloat,
        green: CGFloat,
        blue: CGFloat,
        width: Int = 400,
        height: Int = 300,
        stripe: Bool = true
    ) throws -> Data {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) else {
            throw OwnImageTestError.renderFailed
        }
        ctx.setFillColor(red: red, green: green, blue: blue, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        if stripe {
            ctx.setFillColor(red: 0.96, green: 0.96, blue: 0.96, alpha: 1)
            ctx.fill(CGRect(x: 0, y: height / 2 - max(4, height / 16), width: width, height: max(8, height / 8)))
        }
        guard let image = ctx.makeImage() else { throw OwnImageTestError.renderFailed }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil) else {
            throw OwnImageTestError.renderFailed
        }
        CGImageDestinationAddImage(dest, image, nil)
        guard CGImageDestinationFinalize(dest) else { throw OwnImageTestError.renderFailed }
        return out as Data
    }

    static func noisyPNG(width: Int, height: Int, seed: UInt64) throws -> Data {
        var state = seed
        var pixels = [UInt32](repeating: 0, count: width * height)
        for index in pixels.indices {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            pixels[index] = UInt32(truncatingIfNeeded: state >> 32) | 0xFF00_0000
        }
        let out = NSMutableData()
        try pixels.withUnsafeMutableBytes { raw in
            guard let ctx = CGContext(
                data: raw.baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
            ),
            let image = ctx.makeImage(),
            let dest = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 1, nil)
            else { throw OwnImageTestError.renderFailed }
            CGImageDestinationAddImage(dest, image, nil)
            guard CGImageDestinationFinalize(dest) else { throw OwnImageTestError.renderFailed }
        }
        return out as Data
    }

    /// Reads the top-left corner pixel (away from the center stripe) in sRGB [0, 1].
    static func cornerRGB(of image: CGImage) throws -> (r: CGFloat, g: CGFloat, b: CGFloat) {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
        var pixel = [UInt8](repeating: 0, count: 4)
        guard let ctx = CGContext(
            data: &pixel,
            width: 1,
            height: 1,
            bitsPerComponent: 8,
            bytesPerRow: 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { throw OwnImageTestError.renderFailed }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        // Draw only a 1x1 crop from (2, 2) so the center stripe does not blend in.
        guard let cropped = image.cropping(to: CGRect(x: 2, y: 2, width: 4, height: 4)) else {
            throw OwnImageTestError.renderFailed
        }
        ctx.clear(CGRect(x: 0, y: 0, width: 1, height: 1))
        ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return (CGFloat(pixel[0]) / 255, CGFloat(pixel[1]) / 255, CGFloat(pixel[2]) / 255)
    }
}

private enum OwnImageTestError: Error {
    case renderFailed
    case deadline(String)
}

/// Async gate used by tests to hold and release off-actor decode jobs deterministically.
private actor DecodeGate {
    private var startedWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []
    private(set) var startedCount = 0
    private var released = false

    func arrive() async {
        startedCount += 1
        let waiters = startedWaiters
        startedWaiters.removeAll()
        for waiter in waiters { waiter.resume() }
        if released { return }
        await withCheckedContinuation { continuation in
            releaseWaiters.append(continuation)
        }
    }

    func waitUntilStarted(count: Int = 1) async {
        while startedCount < count {
            await withCheckedContinuation { continuation in
                startedWaiters.append(continuation)
            }
        }
    }

    func releaseAll() {
        released = true
        let waiters = releaseWaiters
        releaseWaiters.removeAll()
        for waiter in waiters { waiter.resume() }
    }
}

/// Real session chat view backed by `MachineStore`, `RemiTranscriptRowsView`, and `RemiChatMediaScreen`.
private struct LiveOwnImageChat: View {
    let store: MachineStore
    let key: MachineSessionKey
    var oneLineOverride: Bool? = false
    var allowsSideViewer = true
    var scenePhase: ScenePhase = .active
    var extraEntries: [RemiTranscriptEntry] = []

    private var entries: [RemiTranscriptEntry] {
        let confirmed = (store.transcriptsBySession[key]?.entries ?? [])
            .compactMap(RemiTranscriptEntry.init(transcript:))
        let outgoing = store.outgoingMessages(machineID: key.machineID, sessionID: key.sessionID).map {
            RemiTranscriptEntry(outgoing: $0, putBack: store.putBackState(of: $0))
        }
        return extraEntries + confirmed + outgoing
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                RemiTranscriptRowsView(
                    rows: RemiTranscriptGrouping.rows(for: entries, pinnedEntryIDs: []),
                    expandedEntryIDs: .constant([])
                ) { entry in
                    RemiTranscriptEntryView(
                        entry: entry,
                        onDismissOutgoing: { store.dismissOutgoing(presentationID: $0) },
                        onPutBackOutgoing: { store.putBackOutgoing(presentationID: $0) }
                    )
                }
            }
            .padding(16)
        }
        .modifier(RemiChatMediaScreen(
            store: store,
            session: key,
            allowsSideViewer: allowsSideViewer,
            oneLineOverride: oneLineOverride,
            constrainedUpdates: { AsyncStream { $0.yield(false) } }
        ))
        .environment(\.scenePhase, scenePhase)
    }
}

// MARK: - Source Integration Tests (Real wss:// and Relay Fixtures)

@MainActor @Suite(.serialized)
struct OwnImageSourceTests {
    private let runner = UnifiedComposerSourceTests()
    private nonisolated static let relayRuns = UnifiedComposerSourceTests.relayRuns
    private nonisolated static let imageModes: [String] = relayRuns ? ["direct-tls", "relay"] : ["direct-tls"]

    @Test(arguments: imageModes)
    func showsOwnImageBeforeResultArrivesIncludingImageOnlySend(_ mode: String) async throws {
        try await runner.exercise(mode, ["native-images"]) { fixture in
            let harness = "claude", store = fixture.store, key = fixture.key(harness)
            let transferDir = FileManager.default.temporaryDirectory
                .appendingPathComponent("remi-own-image-transfers-\(UUID())")
            defer { try? FileManager.default.removeItem(at: transferDir) }
            installOwnedImageTransferDir(transferDir, on: store)

            try await runner.ready(fixture, harness)
            let redPNG = try OwnImageTestArtwork.solidPNG(red: 0.85, green: 0.15, blue: 0.15, width: 800, height: 600)
            await fixture.stage(redPNG, .png, on: harness)
            try #require(fixture.box(harness)?.image == .ready)
            // Protected upload copy is already cleaned up right after staging (never retained for preview).
            #expect(snapshotFileCount(in: transferDir) == 0)

            let view = RenderedView(LiveOwnImageChat(store: store, key: key), size: CGSize(width: 440, height: 600))
            defer { view.close() }

            // Hold composer_submit_result so we observe the image BEFORE the host answers.
            try await fixture.run(harness, "hold-results")
            let draft = fixture.draft(harness)
            draft.text = "Keep the button inside the card."
            let sendTask = Task {
                let controller = RemiSessionSendController()
                let started = controller.submit(
                    state: .liveMain(promptWaiting: false),
                    draft: draft,
                    hasConfirmedImageDraft: true,
                    preserveText: true
                ) { await store.send($0, claudeSessionId: fixture.row(harness)?.claudeSessionId) }
                #expect(started)
                await controller.waitForInFlightSubmission()
                return !controller.sendFailed
            }

            try await runner.until("outgoing row appears while held") {
                fixture.rows(harness).last?.delivery == .composerPending
            }
            let row1 = try #require(fixture.rows(harness).last)
            try await runner.until("preview decodes while result is held") {
                store.ownImage(presentationID: row1.presentationID, session: key)?.phase == .ready
            }
            try await view.settle()

            let preview1 = try #require(store.ownImagePreview(presentationID: row1.presentationID, session: key))
            #expect(max(preview1.width, preview1.height) <= 640)
            let rgb1 = try OwnImageTestArtwork.cornerRGB(of: preview1)
            #expect(rgb1.r > 0.7 && rgb1.g < 0.3 && rgb1.b < 0.3)

            let imageButton = try #require(view.element("Your image"))
            #expect(imageButton.frame.height <= 112)
            #expect(imageButton.frame.width <= 200)
            #expect(view.shows("Keep the button inside the card."))
            // Image stands above the person's words (AppKit screen Y increases upward).
            let words = try #require(view.elements.first { $0.text.contains("Keep the button inside the card.") })
            #expect(imageButton.frame.minY >= words.frame.maxY - 2)

            // Release the held result; image remains visible on the accepted row.
            try await fixture.run(harness, "release-results")
            #expect(await sendTask.value)
            #expect(fixture.rows(harness).last?.delivery.isAccepted == true)
            #expect(store.ownImage(presentationID: row1.presentationID, session: key)?.phase == .ready)
            try await runner.until("chip clears") { fixture.box(harness)?.image == ComposerImage.none }
            // Report the first turn idle so the inert mock terminal accepts the next send.
            try await fixture.run(harness, "idle")

            // Now send an image-only message (empty text) while holding result.
            let bluePNG = try OwnImageTestArtwork.solidPNG(red: 0.15, green: 0.35, blue: 0.85, width: 500, height: 700)
            await fixture.stage(bluePNG, .png, on: harness)
            try #require(fixture.box(harness)?.image == .ready)
            #expect(snapshotFileCount(in: transferDir) == 0)

            try await fixture.run(harness, "hold-results")
            draft.text = ""
            let imageOnlyTask = Task {
                let controller = RemiSessionSendController()
                let started = controller.submit(
                    state: .liveMain(promptWaiting: false),
                    draft: draft,
                    hasConfirmedImageDraft: true,
                    preserveText: true
                ) { await store.send($0, claudeSessionId: fixture.row(harness)?.claudeSessionId) }
                #expect(started)
                await controller.waitForInFlightSubmission()
                return !controller.sendFailed
            }

            try await runner.until("image-only outgoing row tracked") {
                fixture.rows(harness).count == 2 && fixture.rows(harness).last?.delivery == .composerPending
            }
            let row2 = try #require(fixture.rows(harness).last)
            #expect(row2.isImageOnly)
            try await runner.until("image-only preview ready before result") {
                store.ownImage(presentationID: row2.presentationID, session: key)?.phase == .ready
            }
            try await view.settle()
            // No visible "[Image]" placeholder text when the strip identifies the attachment.
            #expect(!view.shows("[Image]"))
            let preview2 = try #require(store.ownImagePreview(presentationID: row2.presentationID, session: key))
            let rgb2 = try OwnImageTestArtwork.cornerRGB(of: preview2)
            #expect(rgb2.b > 0.7 && rgb2.r < 0.3)

            try await fixture.run(harness, "release-results")
            #expect(await imageOnlyTask.value)
            #expect(fixture.rows(harness).last?.delivery.isAccepted == true)
            try await view.settle()
            #expect(!view.shows("[Image]"))
            #expect(store.ownImage(presentationID: row2.presentationID, session: key)?.phase == .ready)
        }
    }

    @Test func queuedAcceptedRefusedPutBackAndUncertainLifecycle() async throws {
        try await runner.exercise("direct-tls", ["native-images"]) { fixture in
            let store = fixture.store
            let greenPNG = try OwnImageTestArtwork.solidPNG(red: 0.15, green: 0.72, blue: 0.28, width: 640, height: 480)

            // 1. Queued -> refused into unchanged draft -> re-sent and accepted.
            let opencode = "opencode", openKey = fixture.key(opencode), openDraft = fixture.draft(opencode)
            try await runner.ready(fixture, opencode)
            await fixture.stage(greenPNG, .png, on: opencode)
            try #require(fixture.box(opencode)?.image == .ready)
            try await fixture.run(opencode, "busy")

            let openView = RenderedView(LiveOwnImageChat(store: store, key: openKey), size: CGSize(width: 440, height: 560))
            defer { openView.close() }

            #expect(await fixture.send("queued with image", to: opencode))
            let queuedRow = try #require(fixture.rows(opencode).last)
            #expect(queuedRow.delivery == .composer(.accepted(.queued, turnID: nil)))
            try await runner.until("queued preview ready") {
                store.ownImage(presentationID: queuedRow.presentationID, session: openKey)?.phase == .ready
            }
            try await openView.settle()
            #expect(openView.element("Your image") != nil)

            // Expire queue while draft is untouched -> refusal goes back to draft, row & preview disappear.
            try await fixture.run(opencode, "expire")
            try await runner.until("refusal restored unchanged draft") {
                openDraft.text == "queued with image" && fixture.box(opencode)?.image == .ready
            }
            #expect(fixture.rows(opencode).isEmpty)
            #expect(store.ownImage(presentationID: queuedRow.presentationID, session: openKey) == nil)
            #expect(store.ownImageMemoryStats.previewBytes == 0)

            // Re-send from the restored draft -> image binds again and succeeds.
            try await fixture.run(opencode, "idle")
            #expect(await fixture.send("queued with image", to: opencode))
            let resentRow = try #require(fixture.rows(opencode).last)
            #expect(resentRow.delivery.isAccepted)
            try await runner.until("resent preview ready") {
                store.ownImage(presentationID: resentRow.presentationID, session: openKey)?.phase == .ready
            }
            store.dismissOutgoing(presentationID: resentRow.presentationID)
            try await runner.until("opencode chip cleared") { fixture.box(opencode)?.image == ComposerImage.none }

            // 2. Refused with a newer draft -> kept on row -> Put back frees display copy -> explicit send works.
            let claude = "claude", claudeKey = fixture.key(claude), claudeDraft = fixture.draft(claude)
            try await runner.ready(fixture, claude)
            await fixture.stage(greenPNG, .png, on: claude)
            try #require(fixture.box(claude)?.image == .ready)
            let claudeView = RenderedView(LiveOwnImageChat(store: store, key: claudeKey), size: CGSize(width: 440, height: 560))
            defer { claudeView.close() }

            try await fixture.run(claude, "hold")
            try await fixture.run(claude, "hold-results")
            claudeDraft.text = "first message"
            let refusedSend = Task {
                let controller = RemiSessionSendController()
                _ = controller.submit(
                    state: .liveMain(promptWaiting: false),
                    draft: claudeDraft,
                    hasConfirmedImageDraft: true,
                    preserveText: true
                ) { await store.send($0, claudeSessionId: fixture.row(claude)?.claudeSessionId) }
                await controller.waitForInFlightSubmission()
            }
            try await runner.until("first send pending") { fixture.rows(claude).last?.delivery == .composerPending }
            let refusedRow = try #require(fixture.rows(claude).last)
            try await runner.until("pending preview ready") {
                store.ownImage(presentationID: refusedRow.presentationID, session: claudeKey)?.phase == .ready
            }
            claudeDraft.text = "newer draft"
            try await fixture.run(claude, "release-results")
            await refusedSend.value

            try await runner.until("refusal kept on row") {
                fixture.rows(claude).last?.delivery == .composer(.refused(.promptUp))
            }
            #expect(fixture.rows(claude).last?.unsent == UnsentMessage(text: "first message", image: .kept))
            #expect(store.ownImage(presentationID: refusedRow.presentationID, session: claudeKey)?.phase == .ready)
            try await claudeView.settle()
            #expect(claudeView.element("Your image") != nil)
            #expect(claudeView.shows(RemiPutBackControl.waiting))

            // Empty newer draft and tap Put back: frees row display copy, restores draft, never auto-sends.
            claudeDraft.text = ""
            try await claudeView.settle()
            try await claudeView.press(RemiPutBackControl.title)
            #expect(claudeDraft.text == "first message")
            #expect(fixture.box(claude)?.image == .ready)
            #expect(fixture.rows(claude).isEmpty)
            #expect(store.ownImage(presentationID: refusedRow.presentationID, session: claudeKey) == nil)
            #expect(store.ownImageMemoryStats.previewBytes == 0)
            let beforeResend = try await fixture.arrived(claude).messages.count

            // 3. Uncertain with no automatic replay: image stays on the uncertain row.
            try await fixture.run(claude, "release")
            try await fixture.run(claude, "idle")
            try await fixture.run(claude, "hold-results")
            let uncertainSend = Task {
                let controller = RemiSessionSendController()
                _ = controller.submit(
                    state: .liveMain(promptWaiting: false),
                    draft: claudeDraft,
                    hasConfirmedImageDraft: true,
                    preserveText: true
                ) { await store.send($0, claudeSessionId: fixture.row(claude)?.claudeSessionId) }
                await controller.waitForInFlightSubmission()
            }
            try await runner.until("second send pending") { fixture.rows(claude).last?.delivery == .composerPending }
            let uncertainRow = try #require(fixture.rows(claude).last)
            try await runner.until("second preview ready") {
                store.ownImage(presentationID: uncertainRow.presentationID, session: claudeKey)?.phase == .ready
            }
            try await fixture.run(claude, "close-child")
            await uncertainSend.value

            try await runner.until("uncertain outcome") {
                if case .composer(.uncertain) = fixture.rows(claude).last?.delivery { return true }
                return false
            }
            #expect(store.ownImage(presentationID: uncertainRow.presentationID, session: claudeKey)?.phase == .ready)
            try await claudeView.settle()
            #expect(claudeView.element("Your image") != nil)
            #expect(claudeView.shows("Delivery uncertain"))
            // No automatic replay occurred after connection loss.
            try await Task.sleep(for: .milliseconds(250))
            #expect(try await fixture.arrived(claude).messages.count == beforeResend + 1)
        }
    }

    @Test(arguments: imageModes)
    func heldOrFailedPreviewNeverBlocksSendOrHeldNo(_ mode: String) async throws {
        try await runner.exercise(mode, ["native-images"]) { fixture in
            let harness = "claude", store = fixture.store, key = fixture.key(harness)
            try await runner.ready(fixture, harness)

            // Part A: Hold preview decode indefinitely -> Send and a held "No" both complete first.
            let gate = DecodeGate()
            store.ownImages.previewDecoder = { data, maxSide in
                await gate.arrive()
                return OwnSentImageDecoder.decode(data: data, maxPixelSize: maxSide)
            }
            let png = try OwnImageTestArtwork.solidPNG(red: 0.25, green: 0.55, blue: 0.75)
            await fixture.stage(png, .png, on: harness)
            try #require(fixture.box(harness)?.image == .ready)

            let view = RenderedView(LiveOwnImageChat(store: store, key: key), size: CGSize(width: 440, height: 560))
            defer { view.close() }

            #expect(await fixture.send("must not wait for preview", to: harness))
            let row1 = try #require(fixture.rows(harness).last)
            #expect(row1.delivery.isAccepted)
            await gate.waitUntilStarted(count: 1)
            // Preview is still waiting while send already completed!
            #expect(store.ownImage(presentationID: row1.presentationID, session: key)?.phase == .waiting)

            // Simulate a held question and answer "No" while preview job is still blocked.
            let machineIndex = try #require(store.machines.firstIndex { $0.id == fixture.machineID })
            let questionID = "q-held-no-\(UUID().uuidString.lowercased())"
            let questionJSON = """
            {
              "type": "question",
              "id": "\(UUID().uuidString.lowercased())",
              "timestamp": "\(WireTimestamp.string())",
              "sessionId": "\(key.sessionID)",
              "question": {
                "id": "\(questionID)",
                "text": "Allow command?",
                "allowsFreeText": false,
                "isAnswered": false,
                "held": true,
                "answerPath": "structured",
                "options": [
                  { "label": "Yes", "value": "yes", "isRecommended": true, "isYes": true, "isNo": false },
                  { "label": "No", "value": "no", "isRecommended": false, "isYes": false, "isNo": true }
                ]
              }
            }
            """
            let heldQuestion = try JSONDecoder().decode(QuestionMessage.self, from: Data(questionJSON.utf8))
            let route = try #require(store.routeBySession[key])
            let gen = try #require(store.connectionGenerations[route])
            store.receive(.question(heldQuestion), from: route, generation: gen)
            #expect(store.machines[machineIndex].questions.contains { $0.question.id == questionID })
            store.answer(machineID: fixture.machineID, sessionId: key.sessionID, questionId: questionID, answer: "no")
            // Prove the real "No" answer frame reaches the session over wss:// or relay while preview is STILL held.
            let answerDeadline = ContinuousClock.now.advanced(by: .seconds(10))
            var sawAnswer = false
            while !sawAnswer, ContinuousClock.now < answerDeadline {
                if try await fixture.arrived(harness).others.contains("answer") {
                    sawAnswer = true
                } else {
                    try await Task.sleep(for: .milliseconds(25))
                }
            }
            #expect(sawAnswer, "Held No answer must reach the session while preview decode is blocked")
            if let pendingID = store.pendingAnswers.keys.first {
                store.receive(
                    .answerResult(AnswerResultMessage(
                        type: "answer_result",
                        id: UUID().uuidString.lowercased(),
                        timestamp: WireTimestamp.string(),
                        requestId: pendingID,
                        sessionId: key.sessionID,
                        questionId: questionID,
                        outcome: "answered"
                    )),
                    from: route,
                    generation: gen
                )
            }
            let resolvedJSON = """
            {
              "type": "question_resolved",
              "id": "\(UUID().uuidString.lowercased())",
              "timestamp": "\(WireTimestamp.string())",
              "sessionId": "\(key.sessionID)",
              "questionId": "\(questionID)",
              "reason": "answered",
              "resolvedBy": "phone"
            }
            """
            store.receive(
                .questionResolved(try JSONDecoder().decode(QuestionResolvedMessage.self, from: Data(resolvedJSON.utf8))),
                from: route,
                generation: gen
            )
            #expect(!store.machines[machineIndex].questions.contains { $0.question.id == questionID })
            #expect(store.ownImage(presentationID: row1.presentationID, session: key)?.phase == .waiting)

            // Release the held preview -> completes cleanly afterward.
            await gate.releaseAll()
            try await runner.until("preview completes after release") {
                store.ownImage(presentationID: row1.presentationID, session: key)?.phase == .ready
            }

            // Part B: Failing preview decode drops bytes, shows count ("1 image") with NO viewer button,
            // and never blocks Send.
            store.dismissOutgoing(presentationID: row1.presentationID)
            try await runner.until("chip ready for next stage") { fixture.box(harness)?.image == ComposerImage.none }
            try await fixture.run(harness, "idle")
            store.ownImages.previewDecoder = { _, _ in nil }
            await fixture.stage(png, .png, on: harness)
            try #require(fixture.box(harness)?.image == .ready)
            #expect(await fixture.send("preview will fail", to: harness))
            let row2 = try #require(fixture.rows(harness).last)
            #expect(row2.delivery.isAccepted)
            try await runner.until("failed preview settles") {
                store.ownImage(presentationID: row2.presentationID, session: key)?.phase == .failed
            }
            try await view.settle()
            let state2 = try #require(store.ownImage(presentationID: row2.presentationID, session: key))
            #expect(!state2.canOpen)
            #expect(store.ownImageMemoryStats.totalBytes == 0)
            #expect(view.shows("1 image"))
            #expect(view.element("Your image") == nil)
            #expect(view.element("1 image", role: .button) == nil)
        }
    }

    @Test func olderDaemonAndPlainWSKeepExistingFlow() async throws {
        // Plain ws:// never enables image attachments and never creates own-image entries.
        try await runner.exercise("direct", ["native-images"]) { fixture in
            try await runner.ready(fixture, "claude")
            #expect(fixture.box("claude")?.takesImages == false)
            #expect(await fixture.send("plain ws text", to: "claude"))
            let row = try #require(fixture.rows("claude").last)
            #expect(fixture.store.ownImage(presentationID: row.presentationID, session: fixture.key("claude")) == nil)
            #expect(fixture.store.ownImageMemoryStats.totalBytes == 0)
        }
        // Older daemon without unified_composer keeps legacy flow with zero own-image entries.
        try await runner.exercise("direct-tls", ["old-sessions", "native-images"]) { fixture in
            let store = fixture.store
            try await runner.until("legacy claude ready") {
                fixture.box("claude") == nil && fixture.row("claude").map {
                    store.nativeChatAvailable(machineID: fixture.machineID, session: $0)
                } == true
            }
            #expect(await fixture.send("legacy text", to: "claude"))
            let row = try #require(fixture.rows("claude").last)
            #expect(store.ownImage(presentationID: row.presentationID, session: fixture.key("claude")) == nil)
            #expect(store.ownImageMemoryStats.totalBytes == 0)
        }
    }

    private func installOwnedImageTransferDir(_ directory: URL, on store: MachineStore) {
        let parent = directory.appendingPathComponent("parent")
        let root = parent.appendingPathComponent("images")
        try? FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        let keychain = TestImageKeychainBackend()
        let service = "live.yooz.remi.tests.ownimage.\(UUID())"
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

    private func snapshotFileCount(in transferDir: URL) -> Int {
        let imagesRoot = transferDir.appendingPathComponent("parent/images")
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: imagesRoot.path) else { return 0 }
        // Snapshot files are non-hidden regular files; journal and marker are dot-prefixed.
        return names.filter { !$0.hasPrefix(".") }.count
    }
}

// MARK: - Unit, Memory, Cleanup, Identity & UI View Tests

@MainActor @Suite(.serialized)
struct OwnImageViewAndMemoryTests {
    private let size = CGSize(width: 440, height: 600)

    private func until(seconds: Int = 5, _ ready: () -> Bool) async throws {
        let deadline = ContinuousClock.now.advanced(by: .seconds(seconds))
        while !ready(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(15)) }
        guard ready() else { throw OwnImageTestError.deadline("condition timed out") }
    }

    /// Lightweight harness over real `MachineStore` + `RemiChatMediaScreen` without needing a network socket.
    @MainActor
    private final class StoreHarness {
        let store: MachineStore
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: 19951, secure: true)
        let generation = UUID()
        let socket = UUID()
        let key: MachineSessionKey
        let binding = AttachedBinding(harness: .claude, harnessSessionId: "conv-1")
        let scope: OutgoingProfileScope
        let groupID: OutgoingGroupID
        var origin: OutgoingOrigin { OutgoingOrigin(endpoint: endpoint, connection: generation, socket: socket) }
        var logs: [String] = []
        let diskCacheDir: URL

        init(maxBytes: Int = OwnSentImageStore.defaultMaxBytes) {
            store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
            store.ownImages.maxBytes = maxBytes
            let sessionID = UUID().uuidString.lowercased()
            key = MachineSessionKey(machineID: store.machines[0].id, sessionID: sessionID)
            store.connectionGenerations[endpoint] = generation
            store.parentByConnection[endpoint] = endpoint
            store.routeBySession[key] = endpoint
            store.machines[0].status = .connected
            store.machines[0].sessions = [
                DiscoverableSession(
                    sessionId: sessionID,
                    name: "proj",
                    projectPath: "/tmp/proj",
                    status: "idle",
                    lastActivity: WireTimestamp.string(),
                    source: "daemon",
                    lastMessage: nil,
                    harness: "claude",
                    canAttach: true,
                    wsPort: 19951,
                    claudeSessionId: "conv-1",
                    transcriptPath: nil,
                    canResume: nil,
                    machineId: nil,
                    harnessSessionId: "conv-1"
                ),
            ]
            scope = store.ensureOutgoingScope(for: store.machines[0])
            groupID = OutgoingGroupID(profile: scope, sessionID: sessionID)

            diskCacheDir = FileManager.default.temporaryDirectory.appendingPathComponent("remi-own-disk-\(UUID())")
            let logBox = LogBox()
            self.logBox = logBox
            store.configureChatMediaCache(ChatMediaDiskCache(directory: diskCacheDir)) { line in
                logBox.append(line)
            }
            store.receive(.chatMediaAdmission(socket: socket, isRelay: false, hub: nil, authorityKey: nil),
                          from: endpoint, generation: generation)
            store.receive(.chatMediaSession(
                sessionID: sessionID,
                ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["chat_media"]),
                binding: .init(harness: "claude", harnessSessionId: "conv-1"),
                attachState: "attached",
                socket: socket
            ), from: endpoint, generation: generation)
        }

        private let logBox: LogBox
        var recordedLogs: [String] { logBox.lines }

        func cleanup() {
            try? FileManager.default.removeItem(at: diskCacheDir)
        }

        @discardableResult
        func trackSent(
            text: String,
            png: Data,
            delivery: OutgoingMessage.Delivery = .composer(.accepted(.started, turnID: nil)),
            isImageOnly: Bool = false,
            requestID: String = UUID().uuidString.lowercased(),
            binding overrideBinding: AttachedBinding? = nil,
            unsent: UnsentMessage? = nil
        ) throws -> OutgoingMessage {
            let normalized = try RemiImageNormalizer.normalize(data: png, sourceContentType: .png)
            let uploadID = UUID()
            let usedBinding = overrideBinding ?? binding
            store.offerStagedOwnImage(uploadID: uploadID, key: key, binding: usedBinding, normalized: normalized)
            let tracked = store.trackOutgoing(
                key: key,
                id: requestID,
                content: isImageOnly ? "[Image]" : text,
                origin: origin,
                scope: scope,
                relayAwaitsAcceptance: false,
                delivery: delivery,
                hasImage: true,
                isImageOnly: isImageOnly
            )
            try #require(tracked)
            if let unsent {
                _ = store.outgoingByGroup[groupID]?.keepUnsent(id: requestID, origin: origin, unsent)
            }
            let message = try #require(store.outgoingByGroup[groupID]?.message(id: requestID, origin: origin))
            let bound = store.bindOwnImage(
                uploadID: uploadID,
                groupID: groupID,
                requestID: requestID,
                presentationID: message.presentationID,
                key: key,
                binding: usedBinding,
                isImageOnly: isImageOnly
            )
            try #require(bound)
            return message
        }

        func receiveUserTranscript(uuid: String, text: String) {
            let now = WireTimestamp.string()
            let msg = TranscriptContentMessage(
                type: "transcript_content",
                id: UUID().uuidString.lowercased(),
                timestamp: now,
                sessionId: key.sessionID,
                entryUuid: uuid,
                role: "user",
                content: text,
                tools: nil,
                model: nil,
                hadThinking: nil,
                usage: nil,
                message: StructuredMessage(
                    id: uuid,
                    sessionId: key.sessionID,
                    sender: "user",
                    content: text,
                    createdAt: now,
                    state: "final",
                    stateChangedAt: now,
                    editedAt: nil,
                    isEditing: false,
                    tool: nil,
                    bullets: [],
                    firstBulletId: nil,
                    lastBulletId: nil
                ),
                isUpdate: false,
                contentBlocks: nil,
                sender: "human"
            )
            store.receive(.transcript(msg), from: endpoint, generation: generation)
        }

        func announceHistoryPersonImage(ref: String, entryUuid: String, artwork: CGImage? = nil) {
            let item = ChatMediaItem(
                ref: ref,
                entryUuid: entryUuid,
                at: WireTimestamp.string(),
                origin: .person,
                mediaType: .png,
                byteLength: 100,
                width: artwork?.width ?? 400,
                height: artwork?.height ?? 300,
                afterEntryUuid: nil
            )
            let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(), sessionId: key.sessionID)
            store.receive(.chatMedia(.items(.init(header: header, requestId: nil, items: [item], final: true, more: false)), socket: socket),
                          from: endpoint, generation: generation)
            if let artwork {
                store.storePreview(artwork, key: key, ref: ref)
            }
        }
    }

    private final class LogBox: @unchecked Sendable {
        private let lock = NSLock()
        private var storage: [String] = []
        var lines: [String] { lock.withLock { storage } }
        func append(_ line: String) { lock.withLock { storage.append(line) } }
    }

    @Test func equalMessagesKeepDistinctImagesOutOfOrderAndTransitionToHistoryOneStripOnly() async throws {
        let h = StoreHarness()
        defer { h.cleanup() }

        let bluePNG = try OwnImageTestArtwork.solidPNG(red: 0.1, green: 0.25, blue: 0.88, width: 640, height: 480)
        let redPNG = try OwnImageTestArtwork.solidPNG(red: 0.88, green: 0.15, blue: 0.15, width: 640, height: 480)

        let gateFirst = DecodeGate()
        let secondDone = DecodeGate()
        h.store.ownImages.previewDecoder = { data, maxSide in
            if data == bluePNG {
                await gateFirst.arrive()
            }
            let image = OwnSentImageDecoder.decode(data: data, maxPixelSize: maxSide)
            if data == redPNG {
                await secondDone.releaseAll()
            }
            return image
        }

        let msg1 = try h.trackSent(text: "Look here", png: bluePNG)
        let msg2 = try h.trackSent(text: "Look here", png: redPNG)

        let view = RenderedView(LiveOwnImageChat(store: h.store, key: h.key), size: size)
        defer { view.close() }

        // Message 2's preview finishes BEFORE message 1's preview!
        try await until { h.store.ownImage(presentationID: msg2.presentationID, session: h.key)?.phase == .ready }
        #expect(h.store.ownImage(presentationID: msg1.presentationID, session: h.key)?.phase == .waiting)

        await gateFirst.releaseAll()
        try await until { h.store.ownImage(presentationID: msg1.presentationID, session: h.key)?.phase == .ready }

        let preview1 = try #require(h.store.ownImagePreview(presentationID: msg1.presentationID, session: h.key))
        let preview2 = try #require(h.store.ownImagePreview(presentationID: msg2.presentationID, session: h.key))
        let rgb1 = try OwnImageTestArtwork.cornerRGB(of: preview1)
        let rgb2 = try OwnImageTestArtwork.cornerRGB(of: preview2)
        #expect(rgb1.b > 0.7 && rgb1.r < 0.3, "Message 1 must keep blue image")
        #expect(rgb2.r > 0.7 && rgb2.b < 0.3, "Message 2 must keep red image")

        // Text-only transcript entry arrives for message 1 -> retires msg1 and drops its local preview;
        // local preview NEVER moves to history entry-1!
        h.receiveUserTranscript(uuid: "entry-1", text: "Look here")
        try await view.settle()
        #expect(h.store.outgoingMessages(machineID: h.key.machineID, sessionID: h.key.sessionID).map(\.id) == [msg2.id])
        #expect(h.store.ownImage(presentationID: msg1.presentationID, session: h.key) == nil)
        #expect(h.store.ownImage(presentationID: msg2.presentationID, session: h.key)?.phase == .ready)
        // Exactly 1 "Your image" button now (only msg2's outgoing row; entry-1 is text-only).
        let buttonsAfterTextOnly = view.elements.filter {
            $0.text == "Your image" && $0.role == NSAccessibility.Role.button.rawValue
        }
        #expect(buttonsAfterTextOnly.count == 1)

        // Now history media arrives for exact entryUuid "entry-1" -> I2c2 renders ONE strip on entry-1,
        // and msg2 keeps its own red preview. Total "Your image" buttons == 2 (one per row, one strip only).
        h.announceHistoryPersonImage(ref: "hist-ref-1", entryUuid: "entry-1", artwork: preview1)
        try await view.settle()
        let buttonsAfterHistory = view.elements.filter {
            $0.text == "Your image" && $0.role == NSAccessibility.Role.button.rawValue
        }
        #expect(buttonsAfterHistory.count == 2)

        // Second transcript entry arrives -> retires msg2 and releases all local bytes.
        h.receiveUserTranscript(uuid: "entry-2", text: "Look here")
        #expect(h.store.ownImage(presentationID: msg2.presentationID, session: h.key) == nil)
        #expect(h.store.ownImageMemoryStats.totalBytes == 0)
    }

    @Test func replacingSelectionReopeningRepairAndChangedBindingRejectStaleBytes() async throws {
        let h = StoreHarness()
        defer { h.cleanup() }
        let redPNG = try OwnImageTestArtwork.solidPNG(red: 0.9, green: 0.1, blue: 0.1)
        let bluePNG = try OwnImageTestArtwork.solidPNG(red: 0.1, green: 0.2, blue: 0.9)
        let normRed = try RemiImageNormalizer.normalize(data: redPNG, sourceContentType: .png)
        let normBlue = try RemiImageNormalizer.normalize(data: bluePNG, sourceContentType: .png)

        // 1. Replacing picker selection discards earlier staged upload and never supplies it to a later send.
        let upload1 = UUID(), upload2 = UUID()
        h.store.offerStagedOwnImage(uploadID: upload1, key: h.key, binding: h.binding, normalized: normRed)
        h.store.discardStagedOwnImage(uploadID: upload1)
        h.store.offerStagedOwnImage(uploadID: upload2, key: h.key, binding: h.binding, normalized: normBlue)
        let failedOldBind = h.store.bindOwnImage(
            uploadID: upload1, groupID: h.groupID, requestID: "req-stale",
            presentationID: "pending:stale", key: h.key, binding: h.binding, isImageOnly: false
        )
        #expect(!failedOldBind)

        // 2. Changed binding cannot bind staged bytes from the previous conversation, and clears bound previews.
        let wrongBinding = AttachedBinding(harness: .claude, harnessSessionId: "conv-2")
        let failedBindingBind = h.store.bindOwnImage(
            uploadID: upload2, groupID: h.groupID, requestID: "req-wrong-binding",
            presentationID: "pending:wrong", key: h.key, binding: wrongBinding, isImageOnly: false
        )
        #expect(!failedBindingBind)

        let msg = try h.trackSent(text: "before rotation", png: bluePNG)
        h.store.requestOwnImagePreview(presentationID: msg.presentationID, session: h.key)
        try await until { h.store.ownImage(presentationID: msg.presentationID, session: h.key)?.phase == .ready }

        // Session rotated -> clears local image data.
        h.store.receive(
            .sessionRotated(SessionRotatedMessage(
                type: "session_rotated",
                id: UUID().uuidString.lowercased(),
                timestamp: WireTimestamp.string(),
                sessionId: h.key.sessionID,
                oldClaudeSessionId: "conv-1",
                newClaudeSessionId: "conv-2",
                reason: "clear"
            )),
            from: h.endpoint,
            generation: h.generation
        )
        #expect(h.store.ownImage(presentationID: msg.presentationID, session: h.key) == nil)
        #expect(h.store.ownImageMemoryStats.totalBytes == 0)

        // 3. Reopening a session (session ended -> new session) clears local image data.
        let msgEnded = try h.trackSent(text: "before end", png: redPNG)
        let now = WireTimestamp.string()
        h.store.receive(
            .sessionUpdate(SessionUpdateMessage(
                type: "session_update",
                id: UUID().uuidString.lowercased(),
                timestamp: now,
                session: SessionWireState(
                    id: h.key.sessionID,
                    name: "proj",
                    startedAt: now,
                    status: "idle",
                    isActive: false,
                    endedAt: now
                )
            )),
            from: h.endpoint,
            generation: h.generation
        )
        #expect(h.store.ownImage(presentationID: msgEnded.presentationID, session: h.key) == nil)
        #expect(h.store.ownImageMemoryStats.totalBytes == 0)

        // 4. Re-pair (addMachine refreshing existing endpoint) clears local image data.
        let msgRepair = try h.trackSent(text: "before repair", png: redPNG)
        #expect(h.store.ownImage(presentationID: msgRepair.presentationID, session: h.key) != nil)
        h.store.addMachine(h.endpoint)
        #expect(h.store.ownImage(presentationID: msgRepair.presentationID, session: h.key) == nil)
        #expect(h.store.ownImageMemoryStats.totalBytes == 0)

        // 5. Lost authority (.rejected) clears local image data.
        h.store.connectionGenerations[h.endpoint] = h.generation
        h.store.parentByConnection[h.endpoint] = h.endpoint
        h.store.routeBySession[h.key] = h.endpoint
        let msgAuth = try h.trackSent(text: "before lost auth", png: redPNG)
        #expect(h.store.ownImage(presentationID: msgAuth.presentationID, session: h.key) != nil)
        h.store.receive(.rejected(reason: "Device revoked"), from: h.endpoint, generation: h.generation)
        #expect(h.store.ownImage(presentationID: msgAuth.presentationID, session: h.key) == nil)
        #expect(h.store.ownImageMemoryStats.totalBytes == 0)
    }

    @Test func memoryLimit64MiBEnforcedWithEvictionAndInFlightViewerAndStripDecodes() async throws {
        #expect(OwnSentImageStore.defaultMaxBytes == 64 * 1024 * 1024)

        // Part A: Real 64 MiB app-wide limit with large high-entropy images and 2,048 px viewer decode.
        let h = StoreHarness(maxBytes: OwnSentImageStore.defaultMaxBytes)
        defer { h.cleanup() }
        // ~3000x3000 noisy PNG (~4-6 MiB encoded each; strip <= 640 px ~1.6 MiB; viewer <= 2048 px ~16 MiB).
        var messages: [OutgoingMessage] = []
        for idx in 0..<18 {
            let png = try OwnImageTestArtwork.noisyPNG(width: 2400, height: 1800, seed: UInt64(idx + 1))
            let msg = try h.trackSent(text: "Image \(idx)", png: png)
            messages.append(msg)
            h.store.requestOwnImagePreview(presentationID: msg.presentationID, session: h.key)
            try await until {
                let phase = h.store.ownImage(presentationID: msg.presentationID, session: h.key)?.phase
                return phase == .ready || phase == .evicted
            }
            #expect(h.store.ownImageMemoryStats.totalBytes <= OwnSentImageStore.defaultMaxBytes)
            #expect(h.store.ownImageMemoryStats.peakBytes <= OwnSentImageStore.defaultMaxBytes)
        }

        // Open viewer on the newest image (bounded to <= 2,048 px on the long side, charged before alloc).
        let newest = try #require(messages.last)
        let newestState = try #require(h.store.ownImage(presentationID: newest.presentationID, session: h.key))
        let token = try #require(newestState.openToken)
        let viewerImage = try #require(await h.store.loadOwnImageForViewer(
            presentationID: newest.presentationID,
            token: token,
            session: h.key
        ))
        #expect(max(viewerImage.width, viewerImage.height) <= 2_048)
        let newestPreview = try #require(h.store.ownImagePreview(presentationID: newest.presentationID, session: h.key))
        #expect(max(newestPreview.width, newestPreview.height) <= 640)

        let statsWithViewer = h.store.ownImageMemoryStats
        #expect(statsWithViewer.viewerBytes > 0)
        #expect(statsWithViewer.totalBytes <= OwnSentImageStore.defaultMaxBytes)
        #expect(statsWithViewer.peakBytes <= OwnSentImageStore.defaultMaxBytes)
        print("OwnImage 64 MiB test: peak=\(statsWithViewer.peakBytes) bytes, active=\(statsWithViewer.totalBytes) bytes (encoded=\(statsWithViewer.encodedBytes), preview=\(statsWithViewer.previewBytes), viewer=\(statsWithViewer.viewerBytes))")

        // Oldest entry was evicted under the 64 MiB limit and keeps count fallback with NO viewer button.
        let oldest = try #require(messages.first)
        let oldestState = try #require(h.store.ownImage(presentationID: oldest.presentationID, session: h.key))
        #expect(oldestState.phase == .evicted)
        #expect(!oldestState.canOpen)
        #expect(oldestState.count == 1)

        // Render just the evicted row to verify count fallback and absence of any viewer button.
        let singleView = RenderedView(
            RemiTranscriptEntryView(entry: .user(id: oldest.presentationID, text: oldest.content))
                .modifier(RemiChatMediaScreen(store: h.store, session: h.key, oneLineOverride: false)),
            size: CGSize(width: 400, height: 220)
        )
        defer { singleView.close() }
        try await singleView.settle()
        #expect(singleView.shows("1 image"))
        #expect(singleView.element("Your image") == nil)
        #expect(singleView.element("1 image", role: .button) == nil)

        // Release viewer display frees viewer bytes immediately.
        h.store.releaseOwnImageViewerDisplay()
        #expect(h.store.ownImageMemoryStats.viewerBytes == 0)

        // Part B: Verify budget is charged BEFORE allocation while preview and viewer decodes are in flight.
        let tight = StoreHarness(maxBytes: 24 * 1024 * 1024)
        defer { tight.cleanup() }
        let viewerGate = DecodeGate()
        tight.store.ownImages.viewerDecoder = { data, maxSide in
            await viewerGate.arrive()
            return OwnSentImageDecoder.decode(data: data, maxPixelSize: maxSide)
        }
        let pngA = try OwnImageTestArtwork.solidPNG(red: 0.5, green: 0.2, blue: 0.7, width: 2400, height: 1800)
        let msgA = try tight.trackSent(text: "In flight check", png: pngA)
        let tokA = try #require(tight.store.ownImage(presentationID: msgA.presentationID, session: tight.key)?.openToken)
        let loadTask = Task {
            await tight.store.loadOwnImageForViewer(presentationID: msgA.presentationID, token: tokA, session: tight.key)
        }
        await viewerGate.waitUntilStarted(count: 1)
        let inFlightStats = tight.store.ownImageMemoryStats
        #expect(inFlightStats.inFlightBytes > 0, "Viewer surface estimate must be charged before allocation completes")
        #expect(inFlightStats.totalBytes <= tight.store.ownImages.maxBytes)
        await viewerGate.releaseAll()
        let decoded = await loadTask.value
        #expect(decoded != nil)
        #expect(tight.store.ownImageMemoryStats.inFlightBytes == 0)
        #expect(tight.store.ownImageMemoryStats.peakBytes <= tight.store.ownImages.maxBytes)
    }

    @Test func dismissSessionMachineAndSignOutDuringPendingJobsReleaseBytesAndBlockLateRepublish() async throws {
        let png = try OwnImageTestArtwork.solidPNG(red: 0.7, green: 0.3, blue: 0.2, width: 800, height: 600)

        for action in ["dismiss", "session", "machine", "signout"] {
            let h = StoreHarness()
            defer { h.cleanup() }

            let previewGate = DecodeGate()
            let viewerGate = DecodeGate()
            h.store.ownImages.previewDecoder = { data, maxSide in
                await previewGate.arrive()
                return OwnSentImageDecoder.decode(data: data, maxPixelSize: maxSide)
            }
            h.store.ownImages.viewerDecoder = { data, maxSide in
                await viewerGate.arrive()
                return OwnSentImageDecoder.decode(data: data, maxPixelSize: maxSide)
            }

            let msg = try h.trackSent(text: "pending \(action)", png: png)
            let token = try #require(h.store.ownImage(presentationID: msg.presentationID, session: h.key)?.openToken)
            h.store.requestOwnImagePreview(presentationID: msg.presentationID, session: h.key)
            let viewerTask = Task {
                await h.store.loadOwnImageForViewer(presentationID: msg.presentationID, token: token, session: h.key)
            }
            await previewGate.waitUntilStarted(count: 1)
            await viewerGate.waitUntilStarted(count: 1)

            switch action {
            case "dismiss":
                h.store.dismissOutgoing(presentationID: msg.presentationID)
            case "session":
                let killReq = UUID().uuidString.lowercased()
                h.store.sessionByKillRequest[killReq] = h.key
                h.store.receive(
                    .killSessionResponse(KillSessionResponseMessage(
                        type: "kill_session_response",
                        id: UUID().uuidString.lowercased(),
                        timestamp: WireTimestamp.string(),
                        success: true,
                        error: nil,
                        requestId: killReq
                    )),
                    from: h.endpoint,
                    generation: h.generation
                )
            case "machine":
                #expect(h.store.removeMachine(h.endpoint))
            case "signout":
                h.store.signOut()
            default: break
            }

            // Immediately gone even before detached jobs finish.
            #expect(h.store.ownImage(presentationID: msg.presentationID, session: h.key) == nil)
            #expect(h.store.ownImagePreview(presentationID: msg.presentationID, session: h.key) == nil)

            // Release both late jobs -> neither may republish preview or viewer, and all bytes drop to 0.
            await previewGate.releaseAll()
            await viewerGate.releaseAll()
            let lateViewer = await viewerTask.value
            #expect(lateViewer == nil, "Late viewer completion must be discarded after \(action)")
            try await until { h.store.ownImageMemoryStats.inFlightBytes == 0 }

            let finalStats = h.store.ownImageMemoryStats
            #expect(finalStats.totalBytes == 0, "\(action) leaked bytes: \(finalStats)")
            #expect(finalStats.encodedBytes == 0)
            #expect(finalStats.previewBytes == 0)
            #expect(finalStats.viewerBytes == 0)
            #expect(h.store.ownImage(presentationID: msg.presentationID, session: h.key) == nil)
            #expect(h.store.ownImagePreview(presentationID: msg.presentationID, session: h.key) == nil)

            // No preview data reached disk cache or logs!
            #expect(!FileManager.default.fileExists(atPath: h.diskCacheDir.path))
            #expect(h.recordedLogs.allSatisfy { !$0.contains("cache_stored") && !$0.contains("bytes=") && !$0.contains("own") })
        }
    }

    @Test func oneLineSettingRestoredPerformsZeroDisplayDecodesBeforeTap() async throws {
        let suite = "OwnImageOneLineTests.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: "remi.chat-media.one-line")

        let h = StoreHarness()
        defer { h.cleanup() }
        var historyFetches = 0
        h.store.ownedChatMediaSend = { _, _, _ in
            historyFetches += 1
            return .sent
        }

        let png = try OwnImageTestArtwork.solidPNG(red: 0.2, green: 0.65, blue: 0.45, width: 640, height: 480)
        let msg = try h.trackSent(text: "With One line on", png: png)

        let view = RenderedView(
            LiveOwnImageChat(store: h.store, key: h.key, oneLineOverride: nil)
                .defaultAppStorage(defaults),
            size: size
        )
        defer { view.close() }
        try await view.settle()

        #expect(view.element("1 image") != nil)
        #expect(view.element("Your image") == nil)
        #expect(h.store.ownImages.stripDecodeStartCount == 0, "One line must perform zero strip decodes before tap")
        #expect(h.store.ownImages.viewerDecodeStartCount == 0, "One line must perform zero viewer decodes before tap")
        #expect(historyFetches == 0)
        #expect(h.store.ownImageMemoryStats.previewBytes == 0)
        #expect(h.store.ownImageMemoryStats.viewerBytes == 0)

        // Tap "1 image" -> opens viewer and decodes on demand.
        try await view.press("1 image")
        try await until { h.store.ownImageMemoryStats.viewerBytes > 0 }
        #expect(h.store.ownImages.viewerDecodeStartCount == 1)
        #expect(h.store.ownImages.stripDecodeStartCount == 0)
        #expect(view.element("Close") != nil)
        #expect(view.shows("Your image"))

        // Close viewer -> releases viewer bytes and returns focus to "1 image".
        try await view.press("Close")
        #expect(view.element("Close") == nil)
        #expect(h.store.ownImageMemoryStats.viewerBytes == 0)
        #expect(h.store.ownImage(presentationID: msg.presentationID, session: h.key)?.phase == .waiting)
    }

    @Test func viewerKeyboardEscapeCloseFocusReturnSideRuleConcealmentAndSteadyPosition() async throws {
        let h = StoreHarness()
        defer { h.cleanup() }
        let gate = DecodeGate()
        h.store.ownImages.previewDecoder = { data, maxSide in
            await gate.arrive()
            return OwnSentImageDecoder.decode(data: data, maxPixelSize: maxSide)
        }

        let png = try OwnImageTestArtwork.solidPNG(red: 0.82, green: 0.28, blue: 0.18, width: 800, height: 500)
        let msg = try h.trackSent(text: "Steady layout message", png: png)

        // 1. Steady chat position as preview arrives.
        let view = RenderedView(
            LiveOwnImageChat(store: h.store, key: h.key).environment(\.controlActiveState, .key),
            size: size
        )
        defer { view.close() }
        try await view.settle()
        let beforeTrigger = try #require(view.element("Your image")).frame
        let beforeWords = try #require(view.elements.first { $0.text.contains("Steady layout message") }).frame
        await gate.releaseAll()
        try await until { h.store.ownImage(presentationID: msg.presentationID, session: h.key)?.phase == .ready }
        try await view.settle()
        let afterTrigger = try #require(view.element("Your image")).frame
        let afterWords = try #require(view.elements.first { $0.text.contains("Steady layout message") }).frame
        #expect(beforeTrigger == afterTrigger, "Tile frame must not jump when preview arrives")
        #expect(beforeWords == afterWords, "Message text must not shift when preview arrives")

        // 2. Tap -> viewer opens, Escape closes it and returns focus to trigger, viewer bytes released.
        try await view.press("Your image")
        try await until { h.store.ownImageMemoryStats.viewerBytes > 0 }
        #expect(view.element("Close")?.isFocused == true)
        #expect(view.shows("Your image"))
        try view.pressKey("\u{1b}", code: 53)
        try await view.settle()
        #expect(view.element("Close") == nil)
        #expect(view.element("Your image")?.isFocused == true)
        #expect(h.store.ownImageMemoryStats.viewerBytes == 0)

        // 3. 900-point side viewer rule (899 modal vs 900 side viewer when allowed, modal when disallowed).
        for (width, sideAllowed) in [(899, true), (900, true), (900, false)] {
            let wideView = RenderedView(
                LiveOwnImageChat(store: h.store, key: h.key, allowsSideViewer: sideAllowed),
                size: CGSize(width: width, height: 560)
            )
            defer { wideView.close() }
            try await wideView.press("Your image")
            #expect(wideView.element("Close") != nil)
            #expect(wideView.shows("Steady layout message") == (sideAllowed && width >= 900))
            try await wideView.press("Close")
        }

        // 4. Background closes own-image viewer (does NOT reopen on foreground), releases viewer bytes,
        // and conceals strip preview while backgrounded.
        let phaseBox = OwnImageScenePhaseBox()
        let bgView = RenderedView(OwnImagePhaseChat(store: h.store, key: h.key, box: phaseBox), size: size)
        defer { bgView.close() }
        try await bgView.settle()
        let tileFrame = try #require(bgView.element("Your image")).frame
        let activeSamples = try bgView.darkSamples(bgView.bitmap(), in: tileFrame)

        try await bgView.press("Your image")
        try await until { h.store.ownImageMemoryStats.viewerBytes > 0 }
        #expect(bgView.element("Close") != nil)

        phaseBox.phase = .background
        try await bgView.settle()
        #expect(bgView.element("Close") == nil, "Background must close own-image viewer")
        #expect(h.store.ownImageMemoryStats.viewerBytes == 0, "Background must release viewer display")
        let concealedSamples = try bgView.darkSamples(bgView.bitmap(), in: tileFrame)
        #expect(activeSamples > concealedSamples, "Background must conceal own-image strip preview")

        phaseBox.phase = .active
        try await bgView.settle()
        #expect(bgView.element("Close") == nil, "Own-image viewer stays closed after returning from background")
        let restoredSamples = try bgView.darkSamples(bgView.bitmap(), in: tileFrame)
        #expect(restoredSamples > concealedSamples)
    }

    // MARK: - Mac Visual Pictures (Opt-in via REMI_OWN_IMAGE_RENDER_DIR)

    @Test(.enabled(if: ProcessInfo.processInfo.environment["REMI_OWN_IMAGE_RENDER_DIR"] != nil))
    func macOwnImagePictures() async throws {
        let dir = URL(fileURLWithPath: try #require(ProcessInfo.processInfo.environment["REMI_OWN_IMAGE_RENDER_DIR"]))
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

        let cardPNG = try OwnImageTestArtwork.solidPNG(red: 0.22, green: 0.44, blue: 0.62, width: 600, height: 450)
        let tallPNG = try OwnImageTestArtwork.solidPNG(red: 0.68, green: 0.31, blue: 0.24, width: 420, height: 780)
        let historyPNG = try OwnImageTestArtwork.solidPNG(red: 0.26, green: 0.54, blue: 0.36, width: 640, height: 420)

        struct SceneSpec {
            let name: String
            let width: CGFloat
            let height: CGFloat
            let dynamicType: DynamicTypeSize
            let oneLine: Bool
            let openViewer: Bool
        }
        let specs: [SceneSpec] = [
            SceneSpec(name: "image-only", width: 420, height: 520, dynamicType: .large, oneLine: false, openViewer: false),
            SceneSpec(name: "sending", width: 420, height: 520, dynamicType: .large, oneLine: false, openViewer: false),
            SceneSpec(name: "refused", width: 420, height: 560, dynamicType: .large, oneLine: false, openViewer: false),
            SceneSpec(name: "uncertain", width: 420, height: 560, dynamicType: .large, oneLine: false, openViewer: false),
            SceneSpec(name: "one-line", width: 420, height: 520, dynamicType: .large, oneLine: true, openViewer: false),
            SceneSpec(name: "viewer-narrow", width: 420, height: 560, dynamicType: .large, oneLine: false, openViewer: true),
            SceneSpec(name: "viewer-wide", width: 1020, height: 600, dynamicType: .large, oneLine: false, openViewer: true),
            SceneSpec(name: "history-arrival", width: 520, height: 580, dynamicType: .large, oneLine: false, openViewer: false),
            SceneSpec(name: "largest-text", width: 460, height: 680, dynamicType: .accessibility5, oneLine: false, openViewer: false),
        ]

        for scheme in [ColorScheme.light, .dark] {
            let modeSuffix = scheme == .dark ? "dark" : "light"
            for spec in specs {
                let h = StoreHarness()
                defer { h.cleanup() }
                let contextEntries: [RemiTranscriptEntry] = [
                    .agent(id: "agent-intro", text: "Check the card layout on narrow widths and in dark mode."),
                ]
                var waitPresentationID: String?
                switch spec.name {
                case "image-only":
                    let msg = try h.trackSent(text: "", png: tallPNG, delivery: .composer(.accepted(.started, turnID: nil)), isImageOnly: true)
                    waitPresentationID = msg.presentationID
                case "sending":
                    let msg = try h.trackSent(text: "Keep the button inside the card.", png: tallPNG, delivery: .composerPending)
                    waitPresentationID = msg.presentationID
                case "refused":
                    let msg = try h.trackSent(
                        text: "Keep the button inside the card.",
                        png: cardPNG,
                        delivery: .composer(.refused(.promptUp)),
                        unsent: UnsentMessage(text: "Keep the button inside the card.", image: .kept)
                    )
                    waitPresentationID = msg.presentationID
                case "uncertain":
                    let msg = try h.trackSent(
                        text: "Keep the button inside the card.",
                        png: cardPNG,
                        delivery: .composer(.uncertain(.deliveryUnknown))
                    )
                    waitPresentationID = msg.presentationID
                case "one-line":
                    _ = try h.trackSent(text: "Keep the button inside the card.", png: cardPNG, delivery: .composer(.accepted(.started, turnID: nil)))
                case "viewer-narrow", "viewer-wide":
                    let msg = try h.trackSent(text: "Keep the button inside the card.", png: cardPNG, delivery: .composer(.accepted(.started, turnID: nil)))
                    waitPresentationID = msg.presentationID
                case "history-arrival":
                    h.receiveUserTranscript(uuid: "hist-u1", text: "Keep the button inside the card.")
                    let histArt = try #require(await Task.detached {
                        OwnSentImageDecoder.decode(data: historyPNG, maxPixelSize: 640)
                    }.value)
                    h.announceHistoryPersonImage(ref: "hist-r1", entryUuid: "hist-u1", artwork: histArt)
                    let msg = try h.trackSent(text: "And tighten the bottom padding too.", png: tallPNG, delivery: .composerPending)
                    waitPresentationID = msg.presentationID
                case "largest-text":
                    let msg = try h.trackSent(
                        text: "Keep the button inside the card.",
                        png: cardPNG,
                        delivery: .composer(.refused(.promptUp)),
                        unsent: UnsentMessage(text: "Keep the button inside the card.", image: .kept)
                    )
                    waitPresentationID = msg.presentationID
                default: break
                }

                let view = RenderedView(
                    LiveOwnImageChat(
                        store: h.store,
                        key: h.key,
                        oneLineOverride: spec.oneLine,
                        extraEntries: contextEntries
                    )
                    .environment(\.dynamicTypeSize, spec.dynamicType),
                    size: CGSize(width: spec.width, height: spec.height),
                    scheme: scheme
                )
                defer { view.close() }
                if let waitPresentationID, !spec.oneLine {
                    try await until { h.store.ownImage(presentationID: waitPresentationID, session: h.key)?.phase == .ready }
                }
                try await view.settle()
                if spec.openViewer {
                    try await view.press("Your image")
                    try await until { h.store.ownImageMemoryStats.viewerBytes > 0 }
                    try await view.settle()
                }
                let pngData = try #require(try view.bitmap().representation(using: .png, properties: [:]))
                try pngData.write(to: dir.appendingPathComponent("mac-\(spec.name)-\(modeSuffix).png"))
            }
        }
    }
}

@MainActor
@Observable
private final class OwnImageScenePhaseBox {
    var phase: ScenePhase = .active
}

private struct OwnImagePhaseChat: View {
    let store: MachineStore
    let key: MachineSessionKey
    let box: OwnImageScenePhaseBox

    var body: some View {
        LiveOwnImageChat(store: store, key: key, scenePhase: box.phase)
    }
}
#endif
