#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Draws the message box in every state on the session screen at iPhone width, in the Mac detail and on
/// a Board tile, into PNG files in `REMI_COMPOSER_RENDER_DIR`. No window is ever on a screen, and all
/// text is synthetic.
@MainActor @Suite(.serialized)
struct UnifiedComposerRenderTests {
    struct Scene: Sendable, CustomTestStringConvertible {
        let name: String
        let box: ComposerPresentation
        var draft = "Please also cover the empty list"
        var row: RemiOutgoingState?
        var testDescription: String { name }
    }

    nonisolated private static func ready(_ notice: ComposerNotice? = nil, image: ComposerImage = .none) -> ComposerPresentation {
        ComposerPresentation(state: .ready, notice: notice, takesImages: true, image: image)
    }

    nonisolated static let scenes = [
        Scene(name: "ready", box: ready()),
        Scene(name: "connecting", box: ComposerPresentation(state: .connecting)),
        Scene(name: "queued", box: ready(), draft: "", row: .composerAccepted(.queued)),
        Scene(name: "busy", box: ready(.refused(.busy))),
        Scene(name: "prompt-up", box: ready(.refused(.promptUp))),
        Scene(name: "tui-busy", box: ready(.refused(.tuiBusy))),
        Scene(name: "uncertain", box: ComposerPresentation(state: .needsReconnect(ComposerCopy.sentence(.partialInput))),
              draft: "", row: .composerUncertain(.partialInput)),
        Scene(name: "lost-while-queued", box: ComposerPresentation(state: .needsReconnect(ComposerCopy.lostWhileQueued)),
              draft: "", row: .composerLostWhileQueued),
        Scene(name: "image", box: ready(image: .ready)),
        Scene(name: "image-expired", box: ready(image: .expired)),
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
        @State private var draft: String

        init(_ scene: Scene) {
            self.scene = scene
            _draft = State(initialValue: scene.draft)
        }

        var body: some View {
            VStack(alignment: .leading, spacing: 16) {
                ForEach(UnifiedComposerRenderTests.entries(of: scene)) { RemiTranscriptEntryView(entry: $0, onDismissOutgoing: { _ in }) }
                Spacer(minLength: 0)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            RemiSessionInteractionBar(
                draft: $draft, state: .liveMain(promptWaiting: false), composer: scene.box, onReconnect: {},
                imageAttachment: RemiImageAttachmentActions(
                    state: ImageAttachmentState(phase: scene.box.image == .none ? .idle : .expired(message: "")),
                    onChooseFile: {}, onClearStatus: { _ in }),
                onSend: { _ in true }, onInterrupt: nil)
            .environment(\.remiOpaqueSurfaces, true)
        }
    }

    private struct Tile: View {
        let scene: Scene
        @State private var draft: String
        @FocusState private var focus: String?

        init(_ scene: Scene) {
            self.scene = scene
            _draft = State(initialValue: scene.draft)
        }

        var body: some View {
            RemiBoardTile<EmptyView>(
                session: RemiSessionSummary(
                    id: "render", machineName: "Studio", name: "Empty list", harness: "opencode", project: "example",
                    status: .idle, isLive: true, acceptsTypedChat: scene.box.state == .ready, composer: scene.box),
                tileKey: "render", size: .regular, isPinned: false, entries: UnifiedComposerRenderTests.entries(of: scene), draft: $draft,
                focus: $focus, onOpen: {}, onSend: { _ in true }, onTogglePin: {},
                extras: RemiBoardTileExtras(onReconnectComposer: {}))
            .padding(12)
        }
    }

    fileprivate static func entries(of scene: Scene) -> [RemiTranscriptEntry] {
        [.agent(id: "agent", text: "The list view now loads its rows in pages.")]
            + (scene.row.map { [.pending(id: "row", text: "Please also cover the empty list", state: $0)] } ?? [])
    }

    @Test(arguments: scenes) func everyStateIsDrawnOnEverySurface(_ scene: Scene) async throws {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        for surface in Surface.allCases {
            let view = surface == .board ? AnyView(Tile(scene)) : AnyView(Conversation(scene))
            let size = surface.size
            let host = NSHostingView(rootView: view.frame(width: size.width, height: size.height)
                .background(Color.white).environment(\.colorScheme, .light))
            host.frame = NSRect(origin: .zero, size: size)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.setFrameOrigin(NSPoint(x: -12000, y: -12000))
            window.contentView = host
            defer { window.contentView = nil }
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(120))
            host.layoutSubtreeIfNeeded()
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            #expect(darkSamples(bitmap) > 40, "\(scene.name) on \(surface.rawValue) is blank")
            #expect(!window.isVisible)
            if let directory = ProcessInfo.processInfo.environment["REMI_COMPOSER_RENDER_DIR"] {
                let png = try #require(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: URL(fileURLWithPath: directory).appendingPathComponent("\(scene.name)-\(surface.rawValue).png"))
            }
        }
    }

    private func darkSamples(_ bitmap: NSBitmapImageRep) -> Int {
        var count = 0
        for y in stride(from: 0, to: bitmap.pixelsHigh, by: 4) {
            for x in stride(from: 0, to: bitmap.pixelsWide, by: 4) {
                guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB), color.alphaComponent > 0.5 else { continue }
                if min(color.redComponent, color.greenComponent, color.blueComponent) < 0.7 { count += 1 }
            }
        }
        return count
    }
}
#endif
