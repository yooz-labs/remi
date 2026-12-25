#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Renders all four states of the clear-the-computer-draft notice at iPhone, iPad and Mac width,
/// light and dark, plus largest text size, writing PNG files to `REMI_DELIVERY_RENDER_DIR` (#2008).
@MainActor @Suite(.serialized)
struct ComposerClearRenderTests {
    enum Device: String, CaseIterable, Sendable {
        case iPhone = "iphone", iPad = "ipad", mac = "mac"
        var size: CGSize {
            switch self {
            case .iPhone: CGSize(width: 390, height: 480)
            case .iPad: CGSize(width: 820, height: 480)
            case .mac: CGSize(width: 1180, height: 480)
            }
        }
    }

    enum Scheme: String, CaseIterable, Sendable {
        case light, dark
        var value: ColorScheme { self == .dark ? .dark : .light }
    }

    struct StateScene: Sendable, CustomTestStringConvertible {
        let name: String
        let phase: ComposerClearPresentation.Phase
        let expectedText: String
        let buttons: [String]
        let sends: Bool
        var testDescription: String { name }
    }

    nonisolated static let scenes: [StateScene] = [
        StateScene(
            name: "offer", phase: .offer,
            expectedText: ComposerCopy.computerDraft,
            buttons: [ComposerCopy.clearAction, ComposerCopy.closeAction], sends: true),
        StateScene(
            name: "confirm", phase: .confirm,
            expectedText: ComposerCopy.clearConfirm,
            buttons: [ComposerCopy.clearConfirmAction, ComposerCopy.keepAction], sends: true),
        StateScene(
            name: "waiting", phase: .waiting,
            expectedText: ComposerCopy.clearingComputerDraft,
            buttons: [], sends: false),
        StateScene(
            name: "finished-uncertain", phase: .finished(.uncertain),
            expectedText: ComposerCopy.sentence(.uncertain)!,
            buttons: [ComposerCopy.clearAction, ComposerCopy.closeAction], sends: true),
        StateScene(
            name: "finished-not-needed", phase: .finished(.refused(.notNeeded)),
            expectedText: ComposerCopy.sentence(.refused(.notNeeded))!,
            buttons: [ComposerCopy.closeAction], sends: true),
    ]

    private struct Surface: View {
        let phase: ComposerClearPresentation.Phase?
        var draftText = "Please also cover the empty list"
        var actions = RemiComposerClearActions()
        @State private var draft: SessionDraft

        init(phase: ComposerClearPresentation.Phase?, draftText: String = "Please also cover the empty list",
             actions: RemiComposerClearActions = RemiComposerClearActions()) {
            self.phase = phase
            self.draftText = draftText
            self.actions = actions
            _draft = State(initialValue: SessionDraft(draftText))
        }

        var body: some View {
            VStack(spacing: 0) {
                VStack(alignment: .leading, spacing: 16) {
                    RemiTranscriptEntryView(
                        entry: .agent(id: "agent", text: "The list view now loads its rows in pages."),
                        onDismissOutgoing: { _ in }, onPutBackOutgoing: { _ in })
                    Spacer(minLength: 0)
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)

                RemiSessionInteractionBar(
                    draft: draft,
                    state: .liveMain(promptWaiting: false),
                    composer: ComposerPresentation(
                        state: .ready,
                        notice: phase == nil ? nil : .refused(.tuiBusy),
                        clear: phase.map { ComposerClearPresentation(phase: $0) },
                        takesImages: true),
                    clearComputerDraft: actions,
                    imageAttachment: RemiImageAttachmentActions(
                        state: ImageAttachmentState(phase: .idle), onChooseFile: {}, onClearStatus: { _ in }),
                    onSend: { _ in true },
                    onInterrupt: nil)
                .environment(\.remiOpaqueSurfaces, true)
            }
        }
    }

    private struct InteractiveSurface: View {
        @State var phase: ComposerClearPresentation.Phase? = .offer
        @State private var draft = SessionDraft("Keep this draft")
        var onConfirmTapped: () -> Void = {}

        var body: some View {
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                RemiSessionInteractionBar(
                    draft: draft,
                    state: .liveMain(promptWaiting: false),
                    composer: ComposerPresentation(
                        state: .ready,
                        notice: phase == nil ? nil : .refused(.tuiBusy),
                        clear: phase.map { ComposerClearPresentation(phase: $0) },
                        takesImages: false),
                    clearComputerDraft: RemiComposerClearActions(
                        onAsk: { phase = .confirm },
                        onConfirm: { phase = .waiting; onConfirmTapped() },
                        onKeep: { phase = .offer },
                        onClose: { phase = nil }
                    ),
                    onSend: { _ in true },
                    onInterrupt: nil)
                .environment(\.remiOpaqueSurfaces, true)
            }
        }
    }

    private func writeShot(_ view: RenderedView, _ name: String) throws {
        guard let directory = ProcessInfo.processInfo.environment["REMI_DELIVERY_RENDER_DIR"] else { return }
        let url = URL(fileURLWithPath: directory)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let png = try #require(try view.bitmap().representation(using: .png, properties: [:]))
        try png.write(to: url.appendingPathComponent("\(name).png"))
    }

    @Test(arguments: scenes)
    func allFourStatesRenderAtEveryWidthAndColorScheme(_ scene: StateScene) async throws {
        for device in Device.allCases {
            for scheme in Scheme.allCases {
                let label = "clear-\(scene.name)-\(device.rawValue)-\(scheme.rawValue)"
                let view = RenderedView(
                    Surface(phase: scene.phase).environment(\.controlActiveState, .key),
                    size: device.size, scheme: scheme.value)
                defer { view.close() }
                try await view.settle()
                try writeShot(view, label)

                let textElement = try #require(
                    view.elements.first { $0.text == scene.expectedText },
                    "\(label) missing text: \(view.elements.map(\.text))")
                let field = try #require(
                    view.elements.first {
                        $0.role == NSAccessibility.Role.textField.rawValue
                            || $0.role == NSAccessibility.Role.textArea.rawValue
                    }, "\(label) missing message field")
                // Screen coordinates on macOS grow upward: notice sits above the message field.
                #expect(textElement.frame.minY >= field.frame.maxY - 2,
                        "\(label) notice not above field: notice=\(textElement.frame) field=\(field.frame)")

                let allButtons = [
                    ComposerCopy.clearAction, ComposerCopy.clearConfirmAction,
                    ComposerCopy.keepAction, ComposerCopy.closeAction,
                ]
                for title in allButtons {
                    let found = view.element(title)
                    #expect((found != nil) == scene.buttons.contains(title), "\(label) button \(title)")
                }

                let send = try #require(view.element("Send message"), "\(label) missing Send")
                #expect(send.isEnabled == scene.sends, "\(label) Send enabled")
                // The existing tui_busy sentence must not also appear below the field.
                #expect(!view.shows(ComposerCopy.sentence(.tuiBusy)), "\(label) duplicated tui_busy sentence")
            }
        }
    }

    @Test func largestTextSizeWrapsCleanlyAtPhoneWidth() async throws {
        for (name, phase, buttons) in [
            ("offer", ComposerClearPresentation.Phase.offer, [ComposerCopy.clearAction, ComposerCopy.closeAction]),
            ("confirm", ComposerClearPresentation.Phase.confirm, [ComposerCopy.clearConfirmAction, ComposerCopy.keepAction]),
        ] {
            let size = CGSize(width: 390, height: 560)
            let view = RenderedView(
                Surface(phase: phase)
                    .dynamicTypeSize(.accessibility5)
                    .environment(\.controlActiveState, .key),
                size: size, scheme: .light)
            defer { view.close() }
            try await view.settle()
            try writeShot(view, "clear-\(name)-iphone-largest")

            let expectedText = phase == .offer ? ComposerCopy.computerDraft : ComposerCopy.clearConfirm
            let textElement = try #require(view.elements.first { $0.text == expectedText }, "\(name) missing text")
            let bounds = view.onScreen(CGRect(origin: .zero, size: size))
            for title in buttons {
                let button = try #require(view.element(title), "\(name) missing \(title)")
                #expect(button.frame.minX >= bounds.minX - 1 && button.frame.maxX <= bounds.maxX + 1,
                        "\(name) \(title) overflowed width: \(button.frame) vs \(bounds)")
                // Buttons wrap onto a row below the sentence (macOS screen Y grows upward).
                #expect(button.frame.maxY <= textElement.frame.minY + 2,
                        "\(name) \(title) did not wrap below text: button=\(button.frame) text=\(textElement.frame)")
            }
        }
    }

    @Test func everyOutcomeShowsItsExactSentenceAndRetryRule() async throws {
        let outcomes: [(ComposerClearOutcome, Bool)] = [
            (.refused(.busy), true),
            (.refused(.promptUp), true),
            (.refused(.tooSoon), true),
            (.uncertain, true),
            (.refused(.notNeeded), false),
            (.refused(.unsupported), false),
            (.refused(.unavailable), false),
        ]
        for (outcome, expectsRetry) in outcomes {
            let sentence = try #require(ComposerCopy.sentence(outcome))
            let view = RenderedView(
                Surface(phase: .finished(outcome)).environment(\.controlActiveState, .key),
                size: Device.iPhone.size, scheme: .light)
            defer { view.close() }
            try await view.settle()
            #expect(view.shows(sentence), "\(outcome)")
            #expect((view.element(ComposerCopy.clearAction) != nil) == expectsRetry, "\(outcome) retry button")
            #expect(view.element(ComposerCopy.closeAction) != nil, "\(outcome) close button")
        }
    }

    @Test func focusMovesToKeepAndEscapeCancelsConfirm() async throws {
        var confirms = 0
        let view = RenderedView(
            InteractiveSurface(onConfirmTapped: { confirms += 1 }).environment(\.controlActiveState, .key),
            size: Device.mac.size, scheme: .light)
        defer { view.close() }
        try await view.settle()
        #expect(view.shows(ComposerCopy.computerDraft))

        try await view.press(ComposerCopy.clearAction)
        #expect(view.shows(ComposerCopy.clearConfirm))
        let keep = try #require(view.element(ComposerCopy.keepAction))
        #expect(keep.isEnabled)
        // Pressing Escape activates Keep (cancelAction) without confirming Clear.
        try view.pressEscape()
        try await view.settle()
        #expect(view.shows(ComposerCopy.computerDraft))
        #expect(confirms == 0)

        try await view.press(ComposerCopy.closeAction)
        #expect(!view.shows(ComposerCopy.computerDraft))
    }
}
#endif
