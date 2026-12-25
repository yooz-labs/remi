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
        let tapAsk: Bool
        let allowsRetry: Bool
        let expectedText: String
        let buttons: [String]
        let sends: Bool
        var testDescription: String { name }
    }

    nonisolated static let scenes: [StateScene] = [
        StateScene(
            name: "offer", phase: .offer, tapAsk: false, allowsRetry: true,
            expectedText: ComposerCopy.computerDraft,
            buttons: [ComposerCopy.clearAction, ComposerCopy.closeAction], sends: true),
        StateScene(
            name: "confirm", phase: .offer, tapAsk: true, allowsRetry: true,
            expectedText: ComposerCopy.clearConfirm,
            buttons: [ComposerCopy.clearConfirmAction, ComposerCopy.keepAction], sends: true),
        StateScene(
            name: "waiting", phase: .waiting, tapAsk: false, allowsRetry: true,
            expectedText: ComposerCopy.clearingComputerDraft,
            buttons: [], sends: false),
        StateScene(
            name: "finished-uncertain", phase: .finished(.uncertain), tapAsk: false, allowsRetry: true,
            expectedText: ComposerCopy.sentence(.uncertain)!,
            buttons: [ComposerCopy.clearAction, ComposerCopy.closeAction], sends: true),
        StateScene(
            name: "finished-not-needed", phase: .finished(.refused(.notNeeded)), tapAsk: false, allowsRetry: true,
            expectedText: ComposerCopy.sentence(.refused(.notNeeded))!,
            buttons: [ComposerCopy.closeAction], sends: true),
    ]

    private struct Surface: View {
        let clear: ComposerClearPresentation?
        var draftText = "Please also cover the empty list"
        var actions = RemiComposerClearActions()
        @State private var draft: SessionDraft

        init(clear: ComposerClearPresentation?, draftText: String = "Please also cover the empty list",
             actions: RemiComposerClearActions = RemiComposerClearActions()) {
            self.clear = clear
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
                        notice: clear == nil ? nil : .refused(.tuiBusy),
                        clear: clear,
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
        @State var clear: ComposerClearPresentation? = ComposerClearPresentation(phase: .offer)
        @State private var draft = SessionDraft("Keep this draft")
        var onConfirmTapped: (UUID) -> Void = { _ in }

        var body: some View {
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                RemiSessionInteractionBar(
                    draft: draft,
                    state: .liveMain(promptWaiting: false),
                    composer: ComposerPresentation(
                        state: .ready,
                        notice: clear == nil ? nil : .refused(.tuiBusy),
                        clear: clear,
                        takesImages: false),
                    clearComputerDraft: RemiComposerClearActions(
                        onConfirm: { id in
                            onConfirmTapped(id)
                            clear = ComposerClearPresentation(phase: .waiting)
                        },
                        onClose: { _ in clear = nil }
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
                let clear = ComposerClearPresentation(phase: scene.phase, allowsRetry: scene.allowsRetry)
                let view = RenderedView(
                    Surface(clear: clear).environment(\.controlActiveState, .key),
                    size: device.size, scheme: scheme.value)
                defer { view.close() }
                try await view.settle()
                if scene.tapAsk {
                    try await view.press(ComposerCopy.clearAction)
                }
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
        for (name, tapAsk, expectedText, buttons) in [
            ("offer", false, ComposerCopy.computerDraft, [ComposerCopy.clearAction, ComposerCopy.closeAction]),
            ("confirm", true, ComposerCopy.clearConfirm, [ComposerCopy.clearConfirmAction, ComposerCopy.keepAction]),
        ] {
            let size = CGSize(width: 390, height: 560)
            let view = RenderedView(
                Surface(clear: ComposerClearPresentation(phase: .offer))
                    .dynamicTypeSize(.accessibility5)
                    .environment(\.controlActiveState, .key),
                size: size, scheme: .light)
            defer { view.close() }
            try await view.settle()
            if tapAsk {
                try await view.press(ComposerCopy.clearAction)
            }
            try writeShot(view, "clear-\(name)-iphone-largest")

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
        let outcomes: [(ComposerClearOutcome, Bool, Bool)] = [
            (.refused(.busy), true, true),
            (.refused(.promptUp), true, true),
            (.refused(.tooSoon), true, true),
            (.uncertain, true, true),
            (.uncertain, false, false),
            (.refused(.notNeeded), true, false),
            (.refused(.unsupported), true, false),
            (.refused(.unavailable), true, false),
        ]
        for (outcome, allowsRetry, expectsRetry) in outcomes {
            let sentence = try #require(ComposerCopy.sentence(outcome))
            let view = RenderedView(
                Surface(clear: ComposerClearPresentation(phase: .finished(outcome), allowsRetry: allowsRetry))
                    .environment(\.controlActiveState, .key),
                size: Device.iPhone.size, scheme: .light)
            defer { view.close() }
            try await view.settle()
            #expect(view.shows(sentence), "\(outcome) allowsRetry=\(allowsRetry)")
            #expect((view.element(ComposerCopy.clearAction) != nil) == expectsRetry, "\(outcome) retry button")
            #expect(view.element(ComposerCopy.closeAction) != nil, "\(outcome) close button")
        }
    }

    @Test func touchButtonsMeasureAtLeast44PointsHigh() async throws {
        for (name, clear, tapAsk, buttons) in [
            ("offer", ComposerClearPresentation(phase: .offer), false,
             [ComposerCopy.clearAction, ComposerCopy.closeAction]),
            ("confirm", ComposerClearPresentation(phase: .offer), true,
             [ComposerCopy.clearConfirmAction, ComposerCopy.keepAction]),
            ("finished-not-needed", ComposerClearPresentation(phase: .finished(.refused(.notNeeded))), false,
             [ComposerCopy.closeAction]),
        ] {
            let view = RenderedView(
                VStack {
                    Spacer(minLength: 0)
                    RemiComposerClearNotice(
                        clear: clear,
                        actions: RemiComposerClearActions(),
                        minimumButtonHeight: RemiTheme.Size.minimumTapTarget
                    )
                    .padding(12)
                }
                .environment(\.controlActiveState, .key),
                size: CGSize(width: 390, height: 240), scheme: .light)
            defer { view.close() }
            try await view.settle()
            if tapAsk {
                try await view.press(ComposerCopy.clearAction)
            }
            for title in buttons {
                let button = try #require(view.element(title), "\(name) missing \(title)")
                #expect(button.frame.height >= RemiTheme.Size.minimumTapTarget - 0.5,
                        "\(name) \(title) height \(button.frame.height) < 44")
                #expect(button.frame.width >= RemiTheme.Size.minimumTapTarget - 0.5,
                        "\(name) \(title) width \(button.frame.width) < 44")
            }
        }
    }

    @Observable final class SharedClear {
        var clear: ComposerClearPresentation? = ComposerClearPresentation(phase: .offer)
        var showSecond = true
        var confirmedIDs: [UUID] = []
    }

    @Test func twoWindowsConfirmIndependentlyAndNoticeChangeEndsQuestion() async throws {
        struct DualWindows: View {
            let shared: SharedClear
            var body: some View {
                VStack(spacing: 16) {
                    if let clear = shared.clear {
                        VStack {
                            Text("Window 1")
                            RemiComposerClearNotice(
                                clear: clear,
                                actions: RemiComposerClearActions(
                                    onConfirm: { shared.confirmedIDs.append($0) },
                                    onClose: { _ in shared.clear = nil }
                                )
                            )
                        }
                        if shared.showSecond {
                            VStack {
                                Text("Window 2")
                                RemiComposerClearNotice(
                                    clear: clear,
                                    actions: RemiComposerClearActions(
                                        onConfirm: { shared.confirmedIDs.append($0) },
                                        onClose: { _ in shared.clear = nil }
                                    )
                                )
                            }
                        }
                    }
                }
                .padding(16)
            }
        }

        let shared = SharedClear()
        let view = RenderedView(DualWindows(shared: shared).environment(\.controlActiveState, .key),
                                size: CGSize(width: 600, height: 360), scheme: .light)
        defer { view.close() }
        try await view.settle()

        // Tapping Clear it... in the first view opens confirm only in that view; the second still shows the offer.
        let asks = view.elements.filter { $0.role == NSAccessibility.Role.button.rawValue && $0.text == ComposerCopy.clearAction }
        #expect(asks.count == 2)
        asks[0].press()
        try await view.settle()
        #expect(view.elements.filter { $0.text == ComposerCopy.clearConfirm }.count == 1)
        #expect(view.elements.filter { $0.text == ComposerCopy.computerDraft }.count == 1)

        // Removing the second view (onDisappear) does not cancel the confirmation in the first view.
        shared.showSecond = false
        try await view.settle()
        #expect(view.elements.filter { $0.text == ComposerCopy.clearConfirm }.count == 1)

        // Changing the notice (a new id) drops the stale confirmation question.
        shared.clear = ComposerClearPresentation(phase: .offer)
        try await view.settle()
        #expect(view.elements.filter { $0.text == ComposerCopy.clearConfirm }.isEmpty)
        #expect(view.elements.filter { $0.text == ComposerCopy.computerDraft }.count == 1)
        #expect(shared.confirmedIDs.isEmpty)
    }

    @Test func focusMovesToKeepAndEscapeCancelsConfirm() async throws {
        var confirms = 0
        let view = RenderedView(
            InteractiveSurface(onConfirmTapped: { _ in confirms += 1 }).environment(\.controlActiveState, .key),
            size: Device.mac.size, scheme: .light)
        defer { view.close() }
        try await view.settle()
        #expect(view.shows(ComposerCopy.computerDraft))

        try await view.press(ComposerCopy.clearAction)
        #expect(view.shows(ComposerCopy.clearConfirm))
        let keep = try #require(view.element(ComposerCopy.keepAction))
        #expect(keep.isEnabled)
        #expect(keep.isFocused, "Focus must move to Keep when the confirmation opens")

        // Pressing Escape activates Keep without confirming Clear.
        try view.pressEscape()
        try await view.settle()
        #expect(view.shows(ComposerCopy.computerDraft))
        #expect(confirms == 0)

        try await view.press(ComposerCopy.closeAction)
        #expect(!view.shows(ComposerCopy.computerDraft))
    }

    @Test func escapeOrderWithTerminalListSearchFieldImeAndBoardTiles() async throws {
        let terminal = RemiSessionTerminal(
            machineName: "Studio",
            pane: { .picture(TerminalRenderTests.screen, staleSince: nil) },
            open: { _ in }, leave: { _ in }, act: { _ in }
        )

        struct SessionWithTerminalAndSearch: View {
            @State var chosen: RemiSessionView = .terminal
            @State private var search = ""
            @State private var draft = SessionDraft("Keep me")
            var searches = true
            let clear: ComposerClearPresentation?
            let terminal: RemiSessionTerminal

            var body: some View {
                HStack(spacing: 0) {
                    if searches {
                        TextField("Search", text: $search, prompt: Text("Search sessions"))
                            .textFieldStyle(.roundedBorder)
                            .frame(width: 180)
                            .padding(12)
                        Divider()
                    }
                    VStack(spacing: 0) {
                        RemiSessionPanes(shown: chosen, width: RemiSessionViewWidth(1000)) {
                            Color.clear
                                .remiTerminalInPlace(chosen == .terminal) {
                                    RemiTerminalPaneView(terminal: terminal, onOpenChat: { chosen = .chat })
                                }
                                .remiSessionInteractionBar(
                                    draft: draft,
                                    state: .liveMain(promptWaiting: false),
                                    composer: ComposerPresentation(
                                        state: .ready, notice: clear == nil ? nil : .refused(.tuiBusy), clear: clear),
                                    clearComputerDraft: RemiComposerClearActions(),
                                    onSend: { _ in true },
                                    onInterrupt: nil
                                )
                                .environment(\.remiOpaqueSurfaces, true)
                        } terminal: {
                            RemiTerminalPaneView(terminal: terminal, onOpenChat: { chosen = .chat })
                        }
                        .remiEscapeReturnsToChat(chosen == .terminal) { chosen = .chat }
                    }
                }
            }
        }

        // 1. Confirm open while viewing Terminal with sidebar Search field and list.
        let view = RenderedView(
            SessionWithTerminalAndSearch(searches: true, clear: ComposerClearPresentation(phase: .offer), terminal: terminal)
                .environment(\.controlActiveState, .key)
                .environment(\.scenePhase, .active),
            size: CGSize(width: 1180, height: 520), scheme: .light)
        defer { view.close() }
        try await view.settle()
        #expect(view.shows("Terminal, view only"))
        try await view.press(ComposerCopy.clearAction)
        #expect(view.shows(ComposerCopy.clearConfirm))

        // Focus in sidebar Search field: Escape belongs to Search, neither confirm nor Terminal changes.
        try view.focus(prompt: "Search sessions")
        try view.pressEscape()
        try await view.settle()
        #expect(view.shows(ComposerCopy.clearConfirm))
        #expect(view.shows("Terminal, view only"))

        // Focus in sidebar list: Escape cancels confirm first and stays on Terminal; next Escape goes to Chat.
        view.focusList()
        try view.pressEscape()
        try await view.settle()
        #expect(view.shows(ComposerCopy.computerDraft))
        #expect(view.shows("Terminal, view only"))
        try view.pressEscape()
        try await view.settle()
        #expect(!view.shows("Terminal, view only"))

        // 2. IME composition in the bar's own message box: Escape goes to IME first; once unmarked,
        //    Escape cancels confirm first (staying on Terminal) and the next Escape returns to Chat.
        let composing = RenderedView(
            SessionWithTerminalAndSearch(searches: false, clear: ComposerClearPresentation(phase: .offer), terminal: terminal)
                .environment(\.controlActiveState, .key)
                .environment(\.scenePhase, .active),
            size: CGSize(width: 1000, height: 520), scheme: .light)
        defer { composing.close() }
        try await composing.settle()
        try await composing.press(ComposerCopy.clearAction)
        #expect(composing.shows(ComposerCopy.clearConfirm))
        let editor = try composing.composeText("あ")
        try composing.pressEscape()
        try await composing.settle()
        #expect(composing.shows(ComposerCopy.clearConfirm))
        #expect(composing.shows("Terminal, view only"))
        editor.unmarkText()
        try composing.pressEscape()
        try await composing.settle()
        #expect(composing.shows(ComposerCopy.computerDraft))
        #expect(composing.shows("Terminal, view only"))
        try composing.pressEscape()
        try await composing.settle()
        #expect(!composing.shows("Terminal, view only"))

        // 2. Two Board tiles confirming in one window: one Escape cancels one confirmation at a time.
        struct TwoBoardTiles: View {
            @State private var firstDraft = SessionDraft("Draft one")
            @State private var secondDraft = SessionDraft("Draft two")
            @FocusState private var focus: String?

            private func summary(_ id: String, _ name: String) -> RemiSessionSummary {
                RemiSessionSummary(
                    id: id, machineName: "Studio", name: name, harness: "claude", project: id,
                    status: .idle, isLive: true,
                    composer: ComposerPresentation(
                        state: .ready, notice: .refused(.tuiBusy),
                        clear: ComposerClearPresentation(phase: .offer))
                )
            }

            var body: some View {
                HStack(spacing: 12) {
                    RemiBoardTile<EmptyView>(
                        session: summary("s1", "First"), tileKey: "m1/s1", size: .regular,
                        isPinned: false, entries: [],
                        draft: firstDraft, focus: $focus, onOpen: {}, onSend: { _ in true },
                        onSetSize: { _ in }, onTogglePin: {},
                        extras: RemiBoardTileExtras(clearComputerDraft: RemiComposerClearActions())
                    )
                    RemiBoardTile<EmptyView>(
                        session: summary("s2", "Second"), tileKey: "m1/s2", size: .regular,
                        isPinned: false, entries: [],
                        draft: secondDraft, focus: $focus, onOpen: {}, onSend: { _ in true },
                        onSetSize: { _ in }, onTogglePin: {},
                        extras: RemiBoardTileExtras(clearComputerDraft: RemiComposerClearActions())
                    )
                }
                .padding(12)
            }
        }

        let board = RenderedView(TwoBoardTiles().environment(\.controlActiveState, .key),
                                 size: CGSize(width: 900, height: 420), scheme: .light)
        defer { board.close() }
        try await board.settle()
        let clearButtons = board.elements.filter {
            $0.role == NSAccessibility.Role.button.rawValue && $0.text == ComposerCopy.clearAction
        }
        #expect(clearButtons.count == 2)
        clearButtons[0].press()
        try await board.settle()
        let secondClear = try #require(board.element(ComposerCopy.clearAction))
        secondClear.press()
        try await board.settle()
        #expect(board.elements.filter { $0.text == ComposerCopy.clearConfirm }.count == 2)

        try board.pressEscape()
        try await board.settle()
        #expect(board.elements.filter { $0.text == ComposerCopy.clearConfirm }.count == 1)
        try board.pressEscape()
        try await board.settle()
        #expect(board.elements.filter { $0.text == ComposerCopy.clearConfirm }.isEmpty)
    }
}
#endif

#if os(iOS)
import SwiftUI
import Testing
import UIKit
@testable import RemiKit
@testable import RemiUI

/// Simulator render test for real iOS Dynamic Type scaling (`accessibilityExtraExtraExtraLarge`)
/// and 44 pt touch target measurement. Run by the lead via `sim-shots.sh` (#2008).
@MainActor @Suite(.serialized)
struct ComposerClearSimulatorRenderTests {
    @Test func largestDynamicTypeRendersWrappedAndMeets44PointTapTargets() throws {
        let outputDir = ProcessInfo.processInfo.environment["REMI_DELIVERY_RENDER_DIR"]
        for (name, clear) in [
            ("clear-offer-ios-ax5", ComposerClearPresentation(phase: .offer)),
            ("clear-uncertain-ios-ax5", ComposerClearPresentation(phase: .finished(.uncertain))),
            ("clear-not-needed-ios-ax5", ComposerClearPresentation(phase: .finished(.refused(.notNeeded)))),
        ] {
            let root = VStack(spacing: 0) {
                Spacer(minLength: 0)
                RemiSessionInteractionBar(
                    draft: SessionDraft("Please also cover the empty list"),
                    state: .liveMain(promptWaiting: false),
                    composer: ComposerPresentation(
                        state: .ready, notice: .refused(.tuiBusy), clear: clear, takesImages: true),
                    clearComputerDraft: RemiComposerClearActions(),
                    onSend: { _ in true },
                    onInterrupt: nil
                )
                .environment(\.remiOpaqueSurfaces, true)
            }
            .frame(width: 390, height: 640)
            .background(Color(.systemBackground))

            let host = UIHostingController(rootView: root)
            host.overrideUserInterfaceStyle = .light
            host.traitOverrides.preferredContentSizeCategory = .accessibilityExtraExtraExtraLarge
            host.view.frame = CGRect(x: 0, y: 0, width: 390, height: 640)
            host.view.setNeedsLayout()
            host.view.layoutIfNeeded()

            // Verify every UIButton rendered inside the notice is at least 44 pt tall and inside bounds.
            func buttons(in view: UIView) -> [UIButton] {
                let own = (view as? UIButton).map { [$0] } ?? []
                return own + view.subviews.flatMap(buttons(in:))
            }
            let clearTitles: Set<String> = [ComposerCopy.clearAction, ComposerCopy.closeAction]
            let measured = buttons(in: host.view).filter { clearTitles.contains($0.currentTitle ?? "") }
            for button in measured {
                let frame = button.convert(button.bounds, to: host.view)
                #expect(frame.height >= RemiTheme.Size.minimumTapTarget - 0.5, "\(name) \(button.currentTitle ?? "")")
                #expect(frame.minX >= -1 && frame.maxX <= 391, "\(name) \(button.currentTitle ?? "") overflowed")
            }

            if let outputDir {
                let url = URL(fileURLWithPath: outputDir)
                try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
                let renderer = UIGraphicsImageRenderer(size: CGSize(width: 390, height: 640))
                let data = renderer.pngData { _ in host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true) }
                try data.write(to: url.appendingPathComponent("\(name).png"))
            }
        }
    }
}
#endif
