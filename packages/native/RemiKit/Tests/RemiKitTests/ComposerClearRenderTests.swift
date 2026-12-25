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
            let size = CGSize(width: 390, height: 240)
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
                size: size, scheme: .light)
            defer { view.close() }
            try await view.settle()
            if tapAsk {
                try await view.press(ComposerCopy.clearAction)
            }
            let bounds = view.onScreen(CGRect(origin: .zero, size: size))
            for title in buttons {
                let button = try #require(view.element(title), "\(name) missing \(title)")
                #expect(button.frame.height >= RemiTheme.Size.minimumTapTarget - 0.5,
                        "\(name) \(title) height \(button.frame.height) < 44")
                #expect(button.frame.width >= RemiTheme.Size.minimumTapTarget - 0.5,
                        "\(name) \(title) width \(button.frame.width) < 44")
                #expect(button.frame.minX >= bounds.minX - 1 && button.frame.maxX <= bounds.maxX + 1,
                        "\(name) \(title) overflowed bounds: \(button.frame) vs \(bounds)")
            }
        }
    }

    @Observable final class SharedClear {
        var clear: ComposerClearPresentation? = ComposerClearPresentation(phase: .offer)
        var showSecond = true
        var confirmedIDs: [UUID] = []
    }

    @Test func twoRealWindowsConfirmAndHandleEscapeIndependently() async throws {
        struct WindowNotice: View {
            let shared: SharedClear
            var body: some View {
                VStack {
                    if let clear = shared.clear {
                        RemiComposerClearNotice(
                            clear: clear,
                            actions: RemiComposerClearActions(
                                onConfirm: { shared.confirmedIDs.append($0) },
                                onClose: { _ in shared.clear = nil }
                            )
                        )
                    }
                    Spacer(minLength: 0)
                }
                .padding(16)
            }
        }

        let shared = SharedClear()
        let first = RenderedView(WindowNotice(shared: shared).environment(\.controlActiveState, .key),
                                 size: CGSize(width: 520, height: 220), scheme: .light)
        defer { first.close() }
        let second = RenderedView(WindowNotice(shared: shared).environment(\.controlActiveState, .key),
                                  size: CGSize(width: 520, height: 220), scheme: .light)
        var secondClosed = false
        defer { if !secondClosed { second.close() } }
        try await first.settle()
        try await second.settle()

        // Tapping Clear it... in the first window opens confirm only there; the second window keeps the offer.
        try await first.press(ComposerCopy.clearAction)
        #expect(first.shows(ComposerCopy.clearConfirm))
        #expect(second.shows(ComposerCopy.computerDraft))

        // Opening confirm in the second window too, then pressing Escape in the first window cancels only the first.
        try await second.press(ComposerCopy.clearAction)
        #expect(second.shows(ComposerCopy.clearConfirm))
        try first.pressEscape()
        try await first.settle()
        try await second.settle()
        #expect(first.shows(ComposerCopy.computerDraft))
        #expect(second.shows(ComposerCopy.clearConfirm))

        // Re-opening confirm in the first window and closing the second window leaves the first confirming.
        try await first.press(ComposerCopy.clearAction)
        second.close()
        secondClosed = true
        try await first.settle()
        #expect(first.shows(ComposerCopy.clearConfirm))

        // Changing the notice (a new id) drops the stale confirmation question.
        shared.clear = ComposerClearPresentation(phase: .offer)
        try await first.settle()
        #expect(first.shows(ComposerCopy.computerDraft))
        #expect(!first.shows(ComposerCopy.clearConfirm))
        #expect(shared.confirmedIDs.isEmpty)
    }

    @Test func escapeIgnoresScrolledOutBoardTileAndHiddenConfirmation() async throws {
        struct ScrolledBoard: View {
            let clear = ComposerClearPresentation(phase: .offer)
            @State private var draft = SessionDraft("Keep me")
            @State private var returnedToChat = false
            @State private var hideTile = false
            @FocusState private var focus: String?

            private var summary: RemiSessionSummary {
                RemiSessionSummary(
                    id: "s1", machineName: "Studio", name: "Top tile", harness: "claude", project: "s1",
                    status: .idle, isLive: true,
                    composer: ComposerPresentation(state: .ready, notice: .refused(.tuiBusy), clear: clear)
                )
            }

            var body: some View {
                ScrollViewReader { proxy in
                    VStack(spacing: 8) {
                        HStack {
                            Button("Scroll down") { proxy.scrollTo("bottom", anchor: .bottom) }
                            Button("Scroll up") { proxy.scrollTo("top", anchor: .top) }
                            Button("Toggle hide") { hideTile.toggle() }
                            Button("Show terminal") { returnedToChat = false }
                            Text(returnedToChat ? "Chat shown" : "Terminal shown")
                        }
                        ScrollView {
                            VStack(spacing: 16) {
                                RemiBoardTile<EmptyView>(
                                    session: summary, tileKey: "m1/s1", size: .regular,
                                    isPinned: false, entries: [],
                                    draft: draft, focus: $focus, onOpen: {}, onSend: { _ in true },
                                    onSetSize: { _ in }, onTogglePin: {},
                                    extras: RemiBoardTileExtras(clearComputerDraft: RemiComposerClearActions())
                                )
                                .opacity(hideTile ? 0 : 1)
                                .id("top")
                                Color.clear.frame(height: 900)
                                Text("Bottom marker").id("bottom")
                            }
                            .padding(12)
                        }
                    }
                    .remiEscapeReturnsToChat(!returnedToChat) { returnedToChat = true }
                }
            }
        }

        let view = RenderedView(ScrolledBoard().environment(\.controlActiveState, .key),
                                size: CGSize(width: 520, height: 380), scheme: .light)
        defer { view.close() }
        try await view.settle()

        // Open confirm on the visible tile, then scroll the mounted tile completely out of view.
        try await view.press(ComposerCopy.clearAction)
        #expect(view.shows(ComposerCopy.clearConfirm))
        try await view.press("Scroll down")
        let windowBounds = view.onScreen(CGRect(origin: .zero, size: CGSize(width: 520, height: 380)))
        let bottom = try #require(view.elements.first { $0.text == "Bottom marker" })
        #expect(windowBounds.intersects(bottom.frame), "ScrollView did not scroll to bottom: \(bottom.frame) vs \(windowBounds)")

        // While the confirming tile is scrolled offscreen, Escape goes to the visible return-to-chat handler.
        try view.pressEscape()
        try await view.settle()
        #expect(view.shows("Chat shown"), "Offscreen mounted tile must not steal Escape")

        // Scrolling back proves the mounted tile kept its confirmation while offscreen.
        try await view.press("Scroll up")
        #expect(view.shows(ComposerCopy.clearConfirm))

        // While hidden (opacity 0), the mounted tile also ignores Escape.
        try await view.press("Show terminal")
        try await view.press("Toggle hide")
        try view.pressEscape()
        try await view.settle()
        #expect(view.shows("Chat shown"), "Hidden mounted tile must not steal Escape")
        try await view.press("Toggle hide")
        #expect(view.shows(ComposerCopy.clearConfirm))

        // Once visible again, Escape cancels the tile's confirmation.
        try view.pressEscape()
        try await view.settle()
        #expect(view.shows(ComposerCopy.computerDraft))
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
