#if os(macOS) && DEBUG
import AppKit
import SwiftUI
import Testing
import UniformTypeIdentifiers
@testable import RemiKit
@testable import RemiUI

/// One session as the app draws it, over the production store. The bar with the conversation above it
/// is what the Mac detail and the iPhone session screen share; the tile is the Board's.
struct LiveSurface: View {
    enum Kind: CaseIterable, Sendable { case session, board }

    let fixture: UnifiedComposerSourceTests.Fixture
    let harness: String
    let kind: Kind
    @State private var controller = RemiSessionSendController()
    @FocusState private var focus: String?

    @MainActor static func render(_ fixture: UnifiedComposerSourceTests.Fixture, _ harness: String, _ kind: Kind) -> RenderedView {
        RenderedView(LiveSurface(fixture: fixture, harness: harness, kind: kind), size: CGSize(width: 480, height: 640))
    }

    private var store: MachineStore { fixture.store }
    private var entries: [RemiTranscriptEntry] {
        fixture.rows(harness).map { RemiTranscriptEntry(outgoing: $0, putBack: store.putBackState(of: $0)) }
    }
    private var structured: StructuredChatComposerState? {
        fixture.box(harness) == nil ? fixture.row(harness).flatMap { store.structuredChatComposerState(machineID: fixture.machineID, session: $0) } : nil
    }
    private var image: RemiImageAttachmentActions? {
        guard structured == nil || fixture.image(harness).holdsText else { return nil }
        return RemiImageAttachmentActions(
            state: fixture.image(harness), onChooseFile: {},
            onClearStatus: { confirmed in
                Task {
                    await store.dismissImageAttachment(machineID: fixture.machineID, sessionID: fixture.id(harness), confirmedPossibleReference: confirmed)
                }
            })
    }
    private func send(_ text: String) async -> Bool {
        await store.sendChat(machineID: fixture.machineID, sessionId: fixture.id(harness), content: text)
    }

    var body: some View {
        switch kind {
        case .session:
            VStack(spacing: 0) {
                ScrollView {
                    ForEach(entries) { RemiTranscriptEntryView(entry: $0, onPutBackOutgoing: { store.putBackOutgoing(presentationID: $0) }) }
                }
                RemiSessionInteractionBar(
                    draft: fixture.draft(harness), state: .liveMain(promptWaiting: false), composer: fixture.box(harness),
                    structuredChat: structured, imageAttachment: image,
                    sendController: controller, onSend: send, onInterrupt: nil)
            }
        case .board:
            RemiBoardTile<EmptyView>(
                session: RemiSessionSummary(
                    id: fixture.id(harness), machineName: "Studio", name: harness, harness: harness, project: "example",
                    status: .idle, isLive: true, composer: fixture.box(harness), structuredChat: structured,
                    imageHoldsText: fixture.image(harness).holdsText),
                tileKey: harness, size: .large, isPinned: false, entries: entries, draft: fixture.draft(harness), focus: $focus,
                onOpen: {}, onSend: send, onTogglePin: {},
                extras: RemiBoardTileExtras(onPutBackOutgoing: { store.putBackOutgoing(presentationID: $0) }))
        }
    }
}

extension LiveSurface.Kind {
    @MainActor func send(_ fixture: UnifiedComposerSourceTests.Fixture, _ harness: String) -> String {
        self == .board ? "Send" : fixture.draft(harness).isEmpty ? "Send image draft" : "Send message"
    }
}

/// What a refusal and a late acceptance do to the draft, on the views that send. The daemon's own
/// result is only held back in the fixture, so that a person can type in between.
extension UnifiedComposerSourceTests {
    private func stageReady(_ fixture: Fixture, _ harness: String) async throws {
        await fixture.stage(try Self.image("fixture.png"), .png, on: harness)
        try #require(fixture.box(harness)?.image == .ready, "The image of \(harness) is not ready: \(fixture.image(harness))")
    }

    /// The text and the image count of each request that arrived.
    private func requests(_ fixture: Fixture, _ harness: String) async throws -> [String] {
        try await fixture.arrived(harness).messages.map { "\($0.content) +\($0.attachments.count)" }
    }

    private func press(_ view: RenderedView, _ surface: LiveSurface.Kind, _ fixture: Fixture, _ harness: String) async throws {
        try await view.press(surface.send(fixture, harness))
    }

    @Test(arguments: LiveSurface.Kind.allCases, ["first ", "a newer one"])
    func aRefusalNeverReachesADraftThatWasTouched(_ surface: LiveSurface.Kind, _ newer: String) async throws {
        try await exercise("direct-tls", ["native-images"]) { fixture in
            let harness = "claude", draft = fixture.draft(harness)
            try await ready(fixture, harness)
            try await stageReady(fixture, harness)
            try await fixture.run(harness, "hold")
            try await fixture.run(harness, "hold-results")
            let view = LiveSurface.render(fixture, harness, surface)
            defer { view.close() }
            draft.text = "first"
            try await press(view, surface, fixture, harness)
            try await until("the send") { fixture.rows(harness).last?.delivery == .composerPending }
            #expect(fixture.box(harness)?.image == .sending)
            #expect(!view.shows("Remove image"), "It is on its way")
            draft.text = newer
            try await fixture.run(harness, "release-results")
            try await until("the refusal") { fixture.rows(harness).last?.delivery == .composer(.refused(.promptUp)) }
            try await view.settle()

            #expect(draft.text == newer)
            #expect(fixture.box(harness)?.image == ComposerImage.none, "The image is the refused message's")
            #expect(fixture.rows(harness).last?.unsent == UnsentMessage(text: "first", hasImage: true))
            // Nothing is offered over a newer draft, and asking for it all the same does nothing.
            #expect(!view.shows(RemiPutBackControl.title))
            #expect(view.shows(RemiPutBackControl.waiting))
            let row = try #require(fixture.rows(harness).last)
            fixture.store.putBackOutgoing(presentationID: row.presentationID)
            #expect(draft.text == newer)
            #expect(fixture.rows(harness).last == row)

            // The next Send carries only the newer text.
            try await fixture.run(harness, "release")
            try await fixture.run(harness, "idle")
            try await press(view, surface, fixture, harness)
            try await until("the newer message") { draft.isEmpty }
            #expect(try await requests(fixture, harness) == ["first +1", "\(newer) +0"])

            // Then the refused one comes back whole, and it goes out only with another Send.
            try await fixture.run(harness, "idle")
            try await view.press(RemiPutBackControl.title)
            #expect(draft.text == "first")
            #expect(fixture.box(harness)?.image == .ready)
            #expect(!fixture.rows(harness).contains { $0.unsent != nil })
            try await Task.sleep(for: .milliseconds(300))
            #expect(try await requests(fixture, harness).count == 2)
            try await press(view, surface, fixture, harness)
            try await until("the message") { draft.isEmpty && fixture.box(harness)?.image == ComposerImage.none }
            #expect(try await requests(fixture, harness).last == "first +1")
            #expect(try await imagesTaken(fixture, harness) == 1)
        }
    }

    /// The other half of the rule: an untouched draft gets both back, and no row repeats them.
    @Test(arguments: LiveSurface.Kind.allCases)
    func aRefusalComesBackWholeIntoAnUntouchedDraft(_ surface: LiveSurface.Kind) async throws {
        try await exercise("direct-tls", ["native-images"]) { fixture in
            let harness = "opencode", draft = fixture.draft(harness)
            try await ready(fixture, harness)
            try await stageReady(fixture, harness)
            try await fixture.run(harness, "busy")
            let view = LiveSurface.render(fixture, harness, surface)
            defer { view.close() }
            draft.text = "older"
            try await press(view, surface, fixture, harness)
            try await until("the queued message") { fixture.rows(harness).last?.delivery == .composer(.accepted(.queued, turnID: nil)) }
            #expect(draft.isEmpty)
            #expect(fixture.box(harness)?.image == ComposerImage.none)
            try await fixture.run(harness, "expire")
            try await until("the whole message") { draft.text == "older" && fixture.box(harness)?.image == .ready }
            #expect(fixture.rows(harness).isEmpty)
            #expect(fixture.box(harness)?.notice == .refused(.queueExpired))
            try await fixture.run(harness, "idle")
            try await Task.sleep(for: .milliseconds(300))
            #expect(try await requests(fixture, harness) == ["older +1"])
        }
    }

    /// An image counts as a change like text does, also one that was removed again. And the image of the
    /// refused message comes back expired once a newer one has taken its place or its connection is gone.
    @Test(arguments: ["added", "added and removed", "connection lost"])
    func anImageIsAChangeOfTheDraftToo(_ change: String) async throws {
        try await exercise("direct-tls", ["native-images"]) { fixture in
            let harness = "opencode", draft = fixture.draft(harness)
            try await ready(fixture, harness)
            // One staged image exists at a time in this app, so only a message without one can wait.
            let withImage = change == "connection lost"
            if withImage { try await stageReady(fixture, harness) }
            try await fixture.run(harness, "busy")
            #expect(await fixture.send("older", to: harness))
            if withImage { draft.text = "newer" } else {
                try await stageReady(fixture, harness)
                if change == "added and removed" {
                    await fixture.store.dismissImageAttachment(machineID: fixture.machineID, sessionID: fixture.id(harness))
                }
            }
            try await fixture.run(harness, "expire")
            try await until("the refusal") { fixture.rows(harness).last?.delivery == .composer(.refused(.queueExpired)) }
            let row = try #require(fixture.rows(harness).last)
            #expect(row.unsent == UnsentMessage(text: "older", hasImage: withImage))
            #expect(draft.text == (withImage ? "newer" : ""))
            #expect(fixture.box(harness)?.image == (change == "added" ? .ready : ComposerImage.none))
            #expect(fixture.store.putBackState(of: row) == (change == "added and removed" ? .offered : .draftInTheWay))
            switch change {
            case "added":
                await fixture.store.dismissImageAttachment(machineID: fixture.machineID, sessionID: fixture.id(harness))
            case "connection lost":
                try await fixture.run(harness, "close-child")
                try await until("the end of the connection") { fixture.box(harness)?.state != .ready }
                try await ready(fixture, harness)
                #expect(fixture.box(harness)?.image == ComposerImage.none, "The newer draft has no chip")
                draft.text = ""
            default: break
            }
            fixture.store.putBackOutgoing(presentationID: row.presentationID)
            #expect(draft.text == "older")
            #expect(fixture.box(harness)?.image == (withImage ? .expired : ComposerImage.none))
            #expect(!fixture.rows(harness).contains(row))
            try await fixture.run(harness, "idle")
            try await Task.sleep(for: .milliseconds(300))
            if withImage { #expect(await !fixture.send("older", to: harness), "The text never goes alone") }
            #expect(try await requests(fixture, harness) == [withImage ? "older +1" : "older +0"])
        }
    }

    /// Behind an older daemon the box sends no image, so a message with one stays whole on its row.
    @Test func aRefusedImageStaysOnItsRowOnTheOlderPath() async throws {
        try await exercise("direct-tls", ["native-images"]) { fixture in
            let harness = "opencode", draft = fixture.draft(harness)
            try await ready(fixture, harness)
            try await stageReady(fixture, harness)
            try await fixture.run(harness, "busy")
            #expect(await fixture.send("older", to: harness))
            draft.text = "newer"
            try await fixture.run(harness, "expire")
            try await until("the refusal") { fixture.rows(harness).last?.delivery == .composer(.refused(.queueExpired)) }
            try await fixture.run(harness, "go-back")
            try await fixture.run(harness, "close-child")
            try await until("the older box") {
                fixture.box(harness) == nil && fixture.row(harness).map {
                    fixture.store.composerReadiness(machineID: fixture.machineID, session: $0).isReady
                } == true
            }
            draft.text = ""
            let row = try #require(fixture.rows(harness).last)
            #expect(fixture.store.putBackState(of: row) == .noImages)
            fixture.store.putBackOutgoing(presentationID: row.presentationID)
            #expect(draft.isEmpty)
            #expect(fixture.rows(harness).contains(row))
            for surface in LiveSurface.Kind.allCases {
                let view = LiveSurface.render(fixture, harness, surface)
                defer { view.close() }
                try await view.settle()
                #expect(view.shows(RemiPutBackControl.noImages))
                #expect(!view.shows(RemiPutBackControl.title))
            }
        }
    }

    /// The app holds one staged image. One that waits on a row gives way to a new one, also of another
    /// session, and a dismissed row lets go of it.
    @Test func aNewImageElsewhereTakesThePlaceOfOneThatWaitsOnARow() async throws {
        try await exercise("direct-tls", ["native-images"]) { fixture in
            try await ready(fixture, "claude")
            try await ready(fixture, "opencode")
            for dismissed in [false, true] {
                try await stageReady(fixture, "claude")
                try await fixture.run("claude", "hold")
                try await fixture.run("claude", "hold-results")
                let draft = fixture.draft("claude")
                draft.text = "with an image"
                let send = Task { await fixture.store.sendChat(machineID: fixture.machineID, sessionId: fixture.id("claude"), content: "with an image") }
                try await until("the send") { fixture.rows("claude").last?.delivery == .composerPending }
                draft.text = "newer"
                try await fixture.run("claude", "release-results")
                #expect(await !send.value)
                let row = try #require(fixture.rows("claude").last)
                #expect(row.unsent?.hasImage == true)
                if dismissed { fixture.store.dismissOutgoing(presentationID: row.presentationID) }
                try await stageReady(fixture, "opencode")
                draft.text = ""
                fixture.store.putBackOutgoing(presentationID: row.presentationID)
                #expect(draft.text == (dismissed ? "" : "with an image"))
                #expect(fixture.box("claude")?.image == (dismissed ? ComposerImage.none : .expired))
                #expect(fixture.box("opencode")?.image == .ready)
                for harness in ["claude", "opencode"] {
                    await fixture.store.dismissImageAttachment(machineID: fixture.machineID, sessionID: fixture.id(harness))
                }
                draft.text = ""
                try await fixture.run("claude", "release")
                try await fixture.run("claude", "idle")
            }
        }
    }

    /// The daemon goes back to v0.9.7 while an image is on the draft. The older path cannot send it, and
    /// the text never goes out without it unasked.
    @Test(arguments: LiveSurface.Kind.allCases, ["claude", "codex"])
    func anImageHoldsItsTextBackOnTheOlderPathToo(_ surface: LiveSurface.Kind, _ harness: String) async throws {
        try await exercise("direct-tls", ["native-images"]) { fixture in
            let draft = fixture.draft(harness)
            try await ready(fixture, harness)
            try await stageReady(fixture, harness)
            draft.text = "What is in this picture?"
            try await fixture.run(harness, "go-back")
            try await fixture.run(harness, "close-child")
            try await until("the older box") {
                fixture.box(harness) == nil && fixture.row(harness).map {
                    fixture.store.composerReadiness(machineID: fixture.machineID, session: $0).isReady
                } == true
            }
            let view = LiveSurface.render(fixture, harness, surface)
            defer { view.close() }
            try await view.settle()
            #expect(view.shows(ComposerCopy.imageExpired))
            #expect(view.shows(ComposerCopy.removeImage))
            #expect(view.element(surface.send(fixture, harness))?.isEnabled == false)
            #expect(await !fixture.store.sendChat(machineID: fixture.machineID, sessionId: fixture.id(harness), content: draft.text))
            try await Task.sleep(for: .milliseconds(300))
            #expect(try await requests(fixture, harness).isEmpty)
            #expect(draft.text == "What is in this picture?")

            // The tile leaves removing an image to the session screen.
            if surface == .board {
                await fixture.store.dismissImageAttachment(machineID: fixture.machineID, sessionID: fixture.id(harness))
            } else { try await view.press("Remove image") }
            try await view.settle()
            #expect(!view.shows(ComposerCopy.removeImage))
            try await press(view, surface, fixture, harness)
            try await until("the older message") { draft.isEmpty }
            try await Task.sleep(for: .milliseconds(300))
            #expect(try await requests(fixture, harness) == ["What is in this picture? +0"])
        }
    }

    /// Send, leave the session, open it again, and only then hear that the message was taken.
    @Test(arguments: LiveSurface.Kind.allCases, [false, true])
    func aLateAcceptanceClearsTheDraftOfAReopenedSession(_ surface: LiveSurface.Kind, _ typesAgain: Bool) async throws {
        try await exercise("direct") { fixture in
            let harness = "claude"
            try await ready(fixture, harness)
            try await fixture.run(harness, "hold-results")
            fixture.draft(harness).text = "sent before leaving"
            do {
                let first = LiveSurface.render(fixture, harness, surface)
                try await press(first, surface, fixture, harness)
                first.close()
            }
            try await until("the send") { fixture.rows(harness).last?.delivery == .composerPending }
            let reopened = LiveSurface.render(fixture, harness, .session)
            defer { reopened.close() }
            try await reopened.settle()
            #expect(reopened.shows("sent before leaving"))
            #expect(reopened.element("Send message")?.isEnabled == false)
            if typesAgain { fixture.draft(harness).text += ", and more" }
            try await fixture.run(harness, "release-results")
            try await until("the acceptance") { fixture.rows(harness).last?.delivery.isAccepted == true }
            try await reopened.settle()
            #expect(fixture.draft(harness).text == (typesAgain ? "sent before leaving, and more" : ""))
            let field = reopened.elements.first { $0.role == NSAccessibility.Role.textField.rawValue || $0.role == NSAccessibility.Role.textArea.rawValue }
            #expect(field?.text == fixture.draft(harness).text)
            #expect(try await requests(fixture, harness) == ["sent before leaving +0"])
        }
    }
}
#endif
