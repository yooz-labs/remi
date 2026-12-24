#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Draws the message box in every state into PNG files in `REMI_COMPOSER_RENDER_DIR`, and checks what
/// it says and offers. There are two production views: the bar that the iPhone session screen and the
/// Mac detail share, at both widths, and the Board tile. All of it runs on macOS, so the phone pictures
/// show the shared bar at iPhone width and not the iPhone screen around it or iOS controls. No window
/// is ever on a screen, and all text is synthetic.
@MainActor @Suite(.serialized)
struct UnifiedComposerRenderTests {
    struct Scene: Sendable, CustomTestStringConvertible {
        let name: String
        let box: ComposerPresentation
        var draft = "Please also cover the empty list"
        var row: RemiOutgoingState?
        /// The session is reached the older way, and its draft has an image that expired.
        var olderPath = false
        /// The line under the field, if any.
        var line: String?
        /// What the chip says, if there is one.
        var chip: String?
        /// Whether Send is on for the draft of this scene.
        var sends = false
        /// Offered on the row or beside the line, if anything.
        var action: String?
        var testDescription: String { name }
    }

    nonisolated private static func ready(_ notice: ComposerNotice? = nil, image: ComposerImage = .none) -> ComposerPresentation {
        ComposerPresentation(state: .ready, notice: notice, takesImages: true, image: image)
    }

    nonisolated private static func reconnect(_ line: String) -> ComposerPresentation {
        ComposerPresentation(state: .needsReconnect(line))
    }

    nonisolated static let scenes = [
        Scene(name: "ready", box: ready(), sends: true),
        Scene(name: "connecting", box: ComposerPresentation(state: .connecting), line: "Connecting"),
        Scene(name: "queued", box: ready(), draft: "", row: .composerAccepted(.queued)),
        Scene(name: "busy", box: ready(.refused(.busy)), line: ComposerCopy.sentence(.busy), sends: true),
        Scene(name: "prompt-up", box: ready(.refused(.promptUp)), line: ComposerCopy.sentence(.promptUp), sends: true),
        Scene(name: "tui-busy", box: ready(.refused(.tuiBusy)), line: ComposerCopy.sentence(.tuiBusy), sends: true),
        Scene(name: "uncertain", box: reconnect(ComposerCopy.sentence(.partialInput)), draft: "",
              row: .composerUncertain(.partialInput), line: ComposerCopy.sentence(.partialInput), action: "Reconnect"),
        Scene(name: "lost-while-queued", box: reconnect(ComposerCopy.lostWhileQueued), draft: "",
              row: .composerLostWhileQueued, line: ComposerCopy.lostWhileQueued, action: "Reconnect"),
        Scene(name: "image", box: ready(image: .ready), chip: "Image attached", sends: true),
        Scene(name: "image-expired", box: ready(image: .expired), chip: ComposerCopy.imageExpired),
        Scene(name: "older-path-image", box: ready(), olderPath: true, line: ComposerCopy.removeImage, chip: ComposerCopy.imageExpired),
        Scene(name: "refused-newer-draft", box: ready(.refused(.busy)), draft: "A newer draft",
              row: .composerUnsent(.refused(.busy), .draftInTheWay), line: ComposerCopy.sentence(.busy), sends: true),
        Scene(name: "refused-put-back", box: ready(), draft: "", row: .composerUnsent(.refused(.busy), .offered),
              action: RemiPutBackControl.title),
        Scene(name: "refused-image-gone", box: ready(), draft: "", row: .composerUnsent(.refused(.busy), .offered, imageDropped: true),
              action: RemiPutBackControl.textTitle),
    ]

    enum Surface: String, CaseIterable, Sendable {
        case phone, mac, board
        var size: CGSize {
            switch self {
            case .phone: CGSize(width: 390, height: 480)
            case .mac: CGSize(width: 860, height: 460)
            case .board: CGSize(width: 420, height: 440)
            }
        }
    }

    private struct Conversation: View {
        let scene: Scene
        @State private var draft: SessionDraft

        init(_ scene: Scene) {
            self.scene = scene
            _draft = State(initialValue: SessionDraft(scene.draft))
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 16) {
                ForEach(UnifiedComposerRenderTests.entries(of: scene)) {
                    RemiTranscriptEntryView(entry: $0, onDismissOutgoing: { _ in }, onPutBackOutgoing: { _ in })
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            RemiSessionInteractionBar(
                draft: draft, state: .liveMain(promptWaiting: false), composer: scene.olderPath ? nil : scene.box, onReconnect: {},
                imageAttachment: RemiImageAttachmentActions(
                    state: ImageAttachmentState(phase: scene.chip == nil ? .idle : .expired(message: ""), holdsText: scene.olderPath),
                    onChooseFile: {}, onClearStatus: { _ in }),
                onSend: { _ in true }, onInterrupt: nil)
            .environment(\.remiOpaqueSurfaces, true)
        }
    }

    private struct Tile: View {
        let scene: Scene
        @State private var draft: SessionDraft
        @FocusState private var focus: String?

        init(_ scene: Scene) {
            self.scene = scene
            _draft = State(initialValue: SessionDraft(scene.draft))
        }

        var body: some View {
            RemiBoardTile<EmptyView>(
                session: RemiSessionSummary(
                    id: "render", machineName: "Studio", name: "Empty list", harness: "opencode", project: "example",
                    status: .idle, isLive: true, acceptsTypedChat: scene.box.state == .ready,
                    composer: scene.olderPath ? nil : scene.box, imageHoldsText: scene.olderPath),
                tileKey: "render", size: .regular, isPinned: false, entries: UnifiedComposerRenderTests.entries(of: scene), draft: draft,
                focus: $focus, onOpen: {}, onSend: { _ in true }, onTogglePin: {},
                extras: RemiBoardTileExtras(onReconnectComposer: {}, onPutBackOutgoing: { _ in }, onRemoveImage: {}))
            .padding(12)
        }
    }

    fileprivate static func entries(of scene: Scene) -> [RemiTranscriptEntry] {
        [.agent(id: "agent", text: "The list view now loads its rows in pages.")]
            + (scene.row.map { [.pending(id: "row", text: "Please also cover the empty list", state: $0)] } ?? [])
    }

    @Test(arguments: scenes) func everyStateIsDrawnOnEverySurface(_ scene: Scene) async throws {
        for surface in Surface.allCases {
            let name = "\(scene.name) on \(surface.rawValue)"
            let view = RenderedView(surface == .board ? AnyView(Tile(scene)) : AnyView(Conversation(scene)), size: surface.size)
            defer { view.close() }
            try await view.settle()
            let bitmap = try view.bitmap()
            if let directory = ProcessInfo.processInfo.environment["REMI_COMPOSER_RENDER_DIR"] {
                let png = try #require(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: URL(fileURLWithPath: directory).appendingPathComponent("\(scene.name)-\(surface.rawValue).png"))
            }
            // The box itself: its field with the draft, and one Send that is on when it can be used.
            let field = try #require(view.elements.first { $0.role == NSAccessibility.Role.textField.rawValue
                || $0.role == NSAccessibility.Role.textArea.rawValue }, "\(name) has no message field")
            #expect(field.text == scene.draft || scene.draft.isEmpty, "\(name)")
            let send = view.element(surface == .board ? "Send" : "Send message") ?? view.element("Send image draft")
            // Without a draft the bar offers its jump button there.
            if surface == .board || !scene.draft.isEmpty {
                #expect(try #require(send, "\(name) has no Send").isEnabled == scene.sends, "\(name)")
            }
            for text in [scene.line, scene.chip, scene.action].compactMap({ $0 }) {
                let drawn = view.elements.filter { $0.text == text }
                #expect(!drawn.isEmpty, "\(name) does not show \(text): \(view.elements.map(\.text))")
                #expect(drawn.contains { view.darkSamples(bitmap, in: $0.frame) > 20 }, "\(text) is blank in \(name)")
            }
            if case .composerUnsent(_, .draftInTheWay, _)? = scene.row { #expect(view.shows(RemiPutBackControl.waiting), "\(name)") }
            #expect(view.shows(RemiPutBackControl.title) == (scene.action == RemiPutBackControl.title), "\(name)")
            #expect(view.shows(RemiPutBackControl.imageDropped) == (scene.row?.imageDropped == true), "\(name)")
            #expect((view.element("Remove image") != nil) == (scene.chip != nil), "\(name)")
            if !scene.draft.isEmpty { #expect(view.darkSamples(bitmap, in: field.frame) > 20, "The draft is blank in \(name)") }
        }
    }
}
#endif
