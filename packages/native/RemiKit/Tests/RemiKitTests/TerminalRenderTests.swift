#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Draws a session's Chat, Terminal and Both, and each reason, from the views that the Mac and iPhone
/// screens share, and uses them as an assistive app would. With `REMI_TERMINAL_RENDER_DIR` set it also
/// writes the pictures there. All of it runs on macOS, so the phone pictures show the shared views at
/// phone width, not iOS controls. macOS does not enlarge text, so the largest size shows the layout
/// that a view chooses for it. No window is ever on a screen, and all text is synthetic.
@MainActor @Suite(.serialized)
struct TerminalRenderTests {
    enum Look: String, CaseIterable, Sendable {
        case light, dark, largest
        var scheme: ColorScheme { self == .dark ? .dark : .light }
        var typeSize: DynamicTypeSize { self == .largest ? .accessibility5 : .large }
    }

    enum Device: String, CaseIterable, Sendable {
        case iPhone = "iphone", iPad = "ipad", mac = "mac"
        var size: CGSize {
            switch self {
            case .iPhone: CGSize(width: 390, height: 760)
            case .iPad: CGSize(width: 820, height: 1000)
            case .mac: CGSize(width: 1180, height: 760)
            }
        }
    }

    final class Uses {
        var opened: Set<UUID> = []
        var opens = 0
        var left = 0
        var acted: [TerminalReason.Action] = []
        var openedChat = 0
    }

    nonisolated static let screen = SessionTerminalSnapshot(
        header: WireHeader(id: "00000000-0000-4000-8000-000000000001", timestamp: "2026-12-24T10:00:00.000Z", sessionId: "s"),
        requestId: "00000000-0000-4000-8000-000000000002", viewId: "AAECAwQFBgcICQoLDA0ODw", revision: 4, columns: 80, rows: 24,
        lines: [
            "~/remi $ bun test packages/daemon/tests/terminal",
            "",
            "tests/terminal/screen.test.ts:",
            "✓ a redraw keeps one bounded screen [12.41ms]",
            "✓ wide characters keep their columns [3.08ms]",
            "",
            " 43 pass",
            " 0 fail",
            "Ran 43 tests across 1 file. [31.20s]",
            "",
            "╭──────────────────────────────────────────────────────────────────────────────╮",
            "│ > Write a message                                                            │",
            "╰──────────────────────────────────────────────────────────────────────────────╯",
            "  ? for shortcuts",
        ] + Array(repeating: "", count: 10),
        cursor: TerminalCursor(row: 11, column: 4))

    private func terminal(_ pane: TerminalPane, _ uses: Uses) -> RemiSessionTerminal {
        RemiSessionTerminal(machineName: "Studio", pane: { pane },
                            open: { uses.opened.insert($0); uses.opens += 1 },
                            leave: { if uses.opened.remove($0) != nil { uses.left += 1 } }, act: { uses.acted.append($0) })
    }

    final class LayoutProbe {
        var scrollWidth: CGFloat = 0
        var contentFrame: CGRect = .zero
    }

    @MainActor @Observable
    final class WidthBox {
        var width: CGFloat
        init(_ width: CGFloat) { self.width = width }
    }

    struct ResizableSession: View {
        let terminal: RemiSessionTerminal
        let uses: Uses
        let widthBox: WidthBox
        let probe: LayoutProbe
        let chosen: RemiSessionView

        var body: some View {
            Session(device: .mac, terminal: terminal, question: nil, uses: uses, layoutProbe: probe, chosen: chosen)
                .frame(width: widthBox.width, height: 760, alignment: .leading)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    /// The session as both screens build it: the bar with the switch, the panes and the message box.
    struct Session: View {
        let device: Device
        let terminal: RemiSessionTerminal
        let question: String?
        let uses: Uses
        /// A field beside the session, as the search of the sessions is.
        var searches = false
        var layoutProbe: LayoutProbe? = nil
        @State var chosen: RemiSessionView
        @State private var width = RemiSessionViewWidth(0)
        @State private var draft = SessionDraft()
        @State private var search = ""

        private var shown: RemiSessionView { width.shown(chosen, isLive: true) }

        var body: some View {
            VStack(spacing: 0) {
                if searches { TextField("Search", text: $search, prompt: Text("Search sessions")).textFieldStyle(.roundedBorder) }
                HStack {
                    Text("Fix the flaky test").font(.headline).lineLimit(1)
                    Spacer()
                    RemiSessionViewSwitch(offered: width.offered(isLive: true), usesWords: width.usesWords,
                                          selection: Binding(get: { shown }, set: { chosen = $0 }))
                }
                .padding(.horizontal, RemiTheme.Spacing.m)
                .frame(height: 52)
                Divider()
                RemiSessionPanes(shown: shown, width: width) {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                            Color.clear.frame(height: 1)
                                .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .named("session-canvas")) }) {
                                    layoutProbe?.contentFrame = $0
                                }
                            ForEach(RemiPreviewData.transcript) { RemiTranscriptEntryView(entry: $0) }
                        }
                        .padding(RemiTheme.Spacing.m)
                        .remiReadableScrollColumn()
                    }
                    .frame(maxWidth: .infinity)
                    .onGeometryChange(for: CGFloat.self, of: \.size.width) {
                        layoutProbe?.scrollWidth = $0
                    }
                    .coordinateSpace(name: "session-canvas")
                    .remiTerminalInPlace(shown == .terminal) { pane }
                    .remiWaitingQuestionLine(shown == .terminal ? question : nil) { chosen = .chat }
                    .remiSessionInteractionBar(draft: draft, state: .liveMain(promptWaiting: question != nil),
                                               composer: ComposerPresentation(state: .ready, takesImages: true),
                                               atLatest: true, onJumpToLatest: {}, onSend: { _ in true }, onInterrupt: nil)
                    .environment(\.remiQuestionLineIsShown, shown == .terminal && question != nil)
                } terminal: { pane }
                    // As in `MacSessionDetail`.
                    .remiEscapeReturnsToChat(shown == .terminal && question == nil) { chosen = .chat }
            }
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = RemiSessionViewWidth($0) }
        }

        private var pane: some View {
            RemiTerminalPaneView(terminal: terminal, onOpenChat: { uses.openedChat += 1; chosen = .chat })
        }
    }

    private func render(_ view: some View, _ look: Look, _ size: CGSize, phase: ScenePhase = .active) -> RenderedView {
        RenderedView(view.dynamicTypeSize(look.typeSize).environment(\.controlActiveState, .key).environment(\.scenePhase, phase),
                     size: size, scheme: look.scheme)
    }

    private func draw(_ device: Device, _ look: Look = .light, _ chosen: RemiSessionView, pane: TerminalPane = .picture(screen, staleSince: nil),
                      question: String? = nil, uses: Uses = Uses()) -> RenderedView {
        render(Session(device: device, terminal: terminal(pane, uses), question: question, uses: uses, chosen: chosen), look, device.size)
    }

    private func write(_ view: RenderedView, _ name: String) throws {
        guard let directory = ProcessInfo.processInfo.environment["REMI_TERMINAL_RENDER_DIR"] else { return }
        try #require(try view.bitmap().representation(using: .png, properties: [:]))
            .write(to: URL(fileURLWithPath: directory).appendingPathComponent(name + ".png"))
    }

    // MARK: The switch

    @Test func iPhoneToolbarKeepsTheSegmentedSwitchOutOfSharedGlass() throws {
        let nativeRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let phone = try String(
            contentsOf: nativeRoot.appendingPathComponent("iPhone/SessionScreen.swift"),
            encoding: .utf8
        )
        // The offscreen Mac harness cannot draw iOS toolbar glass. Check the production item wiring.
        let switchItem = #/ToolbarItem\(placement: \.topBarTrailing\)\s*\{\s*viewSwitch\s*\}\s*\.sharedBackgroundVisibility\(\.hidden\)/#
        #expect(phone.contains(switchItem))
    }

    @Test(arguments: Device.allCases, Look.allCases)
    func eachViewOnEachDevice(_ device: Device, _ look: Look) async throws {
        for chosen in RemiSessionView.allCases where chosen != .both || device == .mac {
            let view = draw(device, look, chosen)
            try await view.settle()
            try write(view, "\(device.rawValue)-\(chosen.rawValue)-\(look.rawValue)")
            #expect(view.shows("Terminal, view only") == (chosen != .chat))
            view.close()
        }
    }

    @Test func bothPutsTheConversationInItsOwnColumn() async throws {
        for start in [RemiSessionView.both, .chat] {
            let view = draw(.mac, .light, start)
            try await view.settle()
            if start == .chat {
                try await view.choose(segment: 2)
            }
            let column = view.onScreen(CGRect(x: 0, y: 0, width: RemiSessionViewWidth(Device.mac.size.width).chatWidth, height: Device.mac.size.height))
            let words = view.elements.filter { $0.text.contains("Please inspect") || $0.text.contains("Build project") }
            #expect(!words.isEmpty && words.allSatisfy { column.insetBy(dx: -1, dy: 0).contains($0.frame) },
                    "from \(start): \(words.map(\.frame)) in \(column)")
            view.close()
        }
    }

    @Test func bothBackToChatRestoresScrollViewAndTranscriptWidth() async throws {
        let probe = LayoutProbe(), uses = Uses()
        let canvas = Device.mac.size
        let view = render(
            Session(device: .mac, terminal: terminal(.picture(Self.screen, staleSince: nil), uses),
                    question: nil, uses: uses, layoutProbe: probe, chosen: .chat),
            .light, canvas
        )
        defer { view.close() }
        try await view.settle()
        let initialScrollWidth = probe.scrollWidth
        let initialContent = probe.contentFrame
        let expectedWidth = min(RemiTheme.Size.readableContentWidth, canvas.width) - RemiTheme.Spacing.m * 2
        let expectedMinX = (canvas.width - min(RemiTheme.Size.readableContentWidth, canvas.width)) / 2 + RemiTheme.Spacing.m
        #expect(abs(initialScrollWidth - canvas.width) <= 1, "initial scroll width \(initialScrollWidth)")
        #expect(abs(initialContent.width - expectedWidth) <= 1, "initial content \(initialContent)")
        #expect(abs(initialContent.minX - expectedMinX) <= 1, "initial minX \(initialContent)")

        try await view.choose(segment: 2)
        let chatWidth = RemiSessionViewWidth(canvas.width).chatWidth
        #expect(abs(probe.scrollWidth - chatWidth) <= 1, "both scroll width \(probe.scrollWidth)")
        #expect(abs(probe.contentFrame.width - (chatWidth - RemiTheme.Spacing.m * 2)) <= 1, "both content \(probe.contentFrame)")

        try await view.choose(segment: 0)
        #expect(abs(probe.scrollWidth - initialScrollWidth) <= 1,
                "after Both -> Chat scroll width \(probe.scrollWidth) vs \(initialScrollWidth)")
        #expect(abs(probe.contentFrame.width - initialContent.width) <= 1,
                "after Both -> Chat content width \(probe.contentFrame) vs \(initialContent)")
        #expect(abs(probe.contentFrame.minX - initialContent.minX) <= 1,
                "after Both -> Chat content minX \(probe.contentFrame) vs \(initialContent)")
    }

    @Test func bothToTerminalToChatRestoresFullWidthAndCenteredColumn() async throws {
        let probe = LayoutProbe(), uses = Uses()
        let canvas = Device.mac.size
        let view = render(
            Session(device: .mac, terminal: terminal(.picture(Self.screen, staleSince: nil), uses),
                    question: nil, uses: uses, layoutProbe: probe, chosen: .chat),
            .light, canvas
        )
        defer { view.close() }
        try await view.settle()
        let initialScrollWidth = probe.scrollWidth
        let initialContent = probe.contentFrame
        let expectedWidth = min(RemiTheme.Size.readableContentWidth, canvas.width) - RemiTheme.Spacing.m * 2
        let expectedMinX = (canvas.width - min(RemiTheme.Size.readableContentWidth, canvas.width)) / 2 + RemiTheme.Spacing.m
        #expect(abs(initialScrollWidth - canvas.width) <= 1, "initial scroll width \(initialScrollWidth)")
        #expect(abs(initialContent.width - expectedWidth) <= 1, "initial content \(initialContent)")
        #expect(abs(initialContent.minX - expectedMinX) <= 1, "initial minX \(initialContent)")

        try await view.choose(segment: 2)
        let chatWidth = RemiSessionViewWidth(canvas.width).chatWidth
        #expect(abs(probe.scrollWidth - chatWidth) <= 1, "both scroll width \(probe.scrollWidth)")
        #expect(abs(probe.contentFrame.width - (chatWidth - RemiTheme.Spacing.m * 2)) <= 1, "both content \(probe.contentFrame)")

        try await view.choose(segment: 1)
        #expect(view.shows("Terminal, view only"))

        try await view.choose(segment: 0)
        #expect(abs(probe.scrollWidth - initialScrollWidth) <= 1,
                "after Both -> Terminal -> Chat scroll width \(probe.scrollWidth) vs \(initialScrollWidth)")
        #expect(abs(probe.contentFrame.width - initialContent.width) <= 1,
                "after Both -> Terminal -> Chat content \(probe.contentFrame) vs \(initialContent)")
        #expect(abs(probe.contentFrame.minX - initialContent.minX) <= 1,
                "after Both -> Terminal -> Chat minX \(probe.contentFrame) vs \(initialContent)")
    }

    @Test func shrinkingAfterVisitingBothResizesWithoutLockingWide() async throws {
        let probe = LayoutProbe(), uses = Uses(), widthBox = WidthBox(1_200)
        let view = render(
            ResizableSession(terminal: terminal(.picture(Self.screen, staleSince: nil), uses),
                             uses: uses, widthBox: widthBox, probe: probe, chosen: .chat),
            .light, CGSize(width: 1_200, height: 760)
        )
        defer { view.close() }
        try await view.settle()
        try await view.choose(segment: 2)
        let initialChatWidth = RemiSessionViewWidth(1_200).chatWidth
        #expect(abs(probe.scrollWidth - initialChatWidth) <= 1, "both scroll width \(probe.scrollWidth)")
        #expect(abs(probe.contentFrame.width - (initialChatWidth - RemiTheme.Spacing.m * 2)) <= 1, "both content \(probe.contentFrame)")
        try await view.choose(segment: 0)

        for nextWidth: CGFloat in [1_200, 800, 500] {
            widthBox.width = nextWidth
            try await view.settle()
            let column = min(RemiTheme.Size.readableContentWidth, nextWidth)
            let expectedContentWidth = column - RemiTheme.Spacing.m * 2
            let expectedMinX = (nextWidth - column) / 2 + RemiTheme.Spacing.m
            #expect(abs(probe.scrollWidth - nextWidth) <= 1,
                    "width \(nextWidth): scroll width \(probe.scrollWidth)")
            #expect(abs(probe.contentFrame.width - expectedContentWidth) <= 1,
                    "width \(nextWidth): content \(probe.contentFrame) expected width \(expectedContentWidth)")
            #expect(abs(probe.contentFrame.minX - expectedMinX) <= 1,
                    "width \(nextWidth): content \(probe.contentFrame) expected minX \(expectedMinX)")
        }
    }

    @Test(arguments: [(390.0, false, false), (599, false, false), (600, true, false), (899, true, false), (900, true, true)])
    func theSessionsOwnWidthDecidesWhatTheSwitchShows(_ width: Double, _ words: Bool, _ both: Bool) {
        let place = RemiSessionViewWidth(width)
        #expect(place.usesWords == words)
        #expect(place.offered(isLive: true) == (both ? [.chat, .terminal, .both] : [.chat, .terminal]))
        #expect(place.offered(isLive: false).isEmpty)
        #expect(place.shown(.both, isLive: true) == (both ? .both : .chat))
        #expect(place.shown(.terminal, isLive: true) == .terminal && place.shown(.terminal, isLive: false) == .chat)
        #expect((420...480).contains(place.chatWidth))
    }

    @Test(arguments: [Device.iPhone, .mac])
    func voiceOverHearsTheNamesOfTheSwitchAndTheChosenOne(_ device: Device) async throws {
        let view = draw(device, .light, .terminal)
        try await view.settle()
        let names = device == .mac ? ["Chat", "Terminal", "Both"] : ["Chat", "Terminal"]
        let parts = names.compactMap { view.element($0, role: .radioButton) }
        #expect(parts.map(\.text) == names, "\(view.elements.map { "\($0.role) \($0.text) \($0.value)" })")
        #expect(!parts.contains { !$0.isEnabled })
        #expect(parts.map { $0.value == "1" || $0.value == "true" } == names.map { $0 == "Terminal" }, "\(parts.map(\.value))")
        view.close()
    }

    @Test func switchingMovesNeitherTheSwitchNorTheMessageBox() async throws {
        let uses = Uses(), view = draw(.iPhone, .light, .chat, uses: uses)
        try await view.settle()
        let placed: Set<String> = [.radioButton, .textField, .textArea].reduce(into: []) { (roles: inout Set<String>, role: NSAccessibility.Role) in
            roles.insert(role.rawValue)
        }
        func frames() -> [CGRect] { view.elements.filter { placed.contains($0.role) }.map(\.frame) }
        let before = frames()
        #expect(before.count >= 3 && uses.opens == 0, "Chat asks for no picture")
        try await view.choose(segment: 1)
        #expect(view.shows("Terminal, view only") && uses.opens == 1)
        #expect(frames() == before)
        try await view.choose(segment: 0)
        #expect(!view.shows("Terminal, view only") && uses.left == 1 && uses.opened.isEmpty)
        #expect(frames() == before)
        view.close()
    }

    @Test func escapeGoesBackToChatUnlessSomebodyElseNeedsIt() async throws {
        let view = draw(.mac, .light, .terminal)
        try await view.settle()
        // A key for another window, such as a sheet, is not this one's.
        try view.pressEscape(inAnotherWindow: true)
        try view.pressEscape(modifiers: .command)
        try await view.settle()
        #expect(view.shows("Terminal, view only"))
        try view.pressEscape()
        try await view.settle()
        #expect(!view.shows("Terminal, view only"))
        view.close()

        // An input method that composes in the message box has the key first.
        let composing = draw(.mac, .light, .terminal)
        try await composing.settle()
        let field = try composing.composeText("あ")
        try composing.pressEscape()
        try await composing.settle()
        #expect(composing.shows("Terminal, view only"))
        field.unmarkText()
        try composing.pressEscape()
        try await composing.settle()
        #expect(!composing.shows("Terminal, view only"), "The box is only focused")
        composing.close()

        // A field elsewhere in the window keeps its key.
        let searching = render(Session(device: .mac, terminal: terminal(.picture(Self.screen, staleSince: nil), Uses()), question: nil,
                                       uses: Uses(), searches: true, chosen: .terminal), .light, Device.mac.size)
        try await searching.settle()
        try searching.focus(prompt: "Search sessions")
        try searching.pressEscape()
        try await searching.settle()
        #expect(searching.shows("Terminal, view only"))
        // A list there has no use for it.
        searching.focusList()
        try searching.pressEscape()
        try await searching.settle()
        #expect(!searching.shows("Terminal, view only"))
        searching.close()

        let asked = draw(.mac, .light, .terminal, question: "Allow Bash to run the tests?")
        try await asked.settle()
        try asked.pressEscape()
        try await asked.settle()
        #expect(asked.shows("Terminal, view only"))
        asked.close()
    }

    /// The field over its buttons at the accessibility sizes, in Chat as well. macOS draws the text itself
    /// no larger, so this is the arrangement; the pictures of the iPhone show the sizes.
    @Test func theMessageBoxKeepsTheWholeWidthAtTheLargestText() async throws {
        for (look, isLarge) in [(Look.light, false), (.largest, true)] {
            for chosen in [RemiSessionView.chat, .terminal] {
                let view = draw(.iPhone, look, chosen)
                try await view.settle()
                let field = try #require(view.elements.first { [NSAccessibility.Role.textField.rawValue, NSAccessibility.Role.textArea.rawValue].contains($0.role) })
                let button = try #require(view.elements.first { $0.text == "Jump to latest" })
                // Screen coordinates count from the bottom.
                #expect((field.frame.minY >= button.frame.maxY) == isLarge, "\(look) \(field.frame) \(button.frame)")
                if isLarge { #expect(field.frame.width > 300) }
                view.close()
            }
        }
    }

    // MARK: The picture

    @Test func thePictureIsOneElementThatReadsOnDemand() async throws {
        let view = render(RemiTerminalPaneContent(pane: .picture(Self.screen, staleSince: nil), machineName: "Studio", act: { _ in }),
                          .light, CGSize(width: 700, height: 500))
        try await view.settle()
        let elements = view.elements.filter { $0.text.contains("Terminal, view only") }
        #expect(elements.count == 1 && elements.first?.value.contains("? for shortcuts") == true, "\(elements.map(\.value))")
        #expect(!view.shows("43 pass"), "Its lines are not read one by one")
        view.close()
    }

    @Test(arguments: [ScenePhase.inactive, .background])
    func nothingIsShownOrAskedForWhileTheAppIsNotInFront(_ phase: ScenePhase) async throws {
        let uses = Uses()
        let view = render(RemiTerminalPaneView(terminal: terminal(.picture(Self.screen, staleSince: nil), uses), onOpenChat: {}),
                          .light, CGSize(width: 390, height: 500), phase: phase)
        try await view.settle()
        #expect(view.shows("Terminal hidden") && !view.shows("Terminal, view only") && uses.opens == 0)
        view.close()
    }

    @Test(arguments: Look.allCases)
    func theOtherStatesOfThePicture(_ look: Look) async throws {
        for (name, pane) in [("opening", TerminalPane.opening), ("reconnecting", .picture(Self.screen, staleSince: Date().addingTimeInterval(-4)))] {
            let view = draw(.iPhone, look, .terminal, pane: pane)
            try await view.settle()
            try write(view, "iphone-\(name)-\(look.rawValue)")
            #expect(view.shows(name == "opening" ? "Opening the terminal" : "Reconnecting"))
            view.close()
        }
    }

    @Test func theAgeCountsUpAndNeverBelowZero() {
        let since = Date(timeIntervalSince1970: 1000)
        #expect(RemiTerminalPaneContent.age(since: since, now: since.addingTimeInterval(4.6)) == "Reconnecting · 4 s ago")
        #expect(RemiTerminalPaneContent.age(since: since, now: since.addingTimeInterval(-2)) == "Reconnecting · 0 s ago")
    }

    @Test(arguments: Device.allCases, Look.allCases)
    func styledTerminalWithHistoryAndWaitingQuestion(_ device: Device, _ look: Look) async throws {
        let vectors = try TerminalViewProtocolTests.vectors()
        let raw = try #require(vectors.positive.first { $0.name == "styled-wide-color" }).raw
        guard case .styledSnapshot(let snapshot) = try TerminalViewMessage.decode(raw),
              let text = snapshot.styledLines?[1] else { Issue.record("Missing styled screen"); return }
        let uses = Uses()
        for scrolled in [true, false] {
            let history: TerminalHistoryDisplay? = scrolled
                ? TerminalHistoryDisplay(viewId: snapshot.viewId, generation: 2,
                    rows: [.init(id: 8, picture: text)], canReadEarlier: false, expired: true)
                : TerminalHistoryDisplay(viewId: snapshot.viewId, generation: 2, canReadEarlier: true)
            let terminal = RemiSessionTerminal(
                machineName: "Studio", pane: { .picture(snapshot, staleSince: nil) }, history: { history })
            let deviceSize = device == .iPad ? CGSize(width: 540, height: 820) : device.size
            let view = render(Session(device: device, terminal: terminal, question: "Waiting for your answer",
                                      uses: uses, chosen: .terminal), look, deviceSize)
            try await view.settle()
            #expect((view.element("Back to live") != nil) == scrolled)
            #expect(view.shows("Earlier lines are no longer available") == scrolled)
            #expect((view.element("Earlier lines") != nil) == !scrolled)
            let selected = try #require(view.element("Terminal", role: .radioButton))
            #expect(["1", "true"].contains(selected.value))
            #expect(view.shows("Terminal, view only"))
            try write(view, "\(device.rawValue)-styled-\(scrolled ? "history" : "live")-\(look.rawValue)")
            view.close()
        }
    }

    @Test func styledRowsKeepCursorAndVisibleBackgroundAndSpeakEscapedText() throws {
        func row(text: String = "", palette: String = "", runs: String = "") throws -> TerminalPictureRow {
            try TerminalPictureRow(WireJSON.parse(
                Data(#"{"text":"\#(text)","geometry":"","palette":"\#(palette)","runs":"\#(runs)"}"#.utf8)), columns: 2)
        }
        let blank = try row()
        let background = try row(palette: "AgAAAA", runs: "AAACAA")
        let inverse = try row(runs: "AAAABA")
        func shown(_ lines: [TerminalPictureRow], cursor: TerminalCursor? = nil) -> [Int] {
            let snapshot = SessionTerminalSnapshot(
                header: Self.screen.header, requestId: Self.screen.requestId, viewId: Self.screen.viewId,
                revision: 0, columns: 2, rows: lines.count, lines: lines.map(\.text), cursor: cursor,
                styledLines: lines)
            return RemiTerminalScreenPresentation(snapshot).shownRows.map(\.id)
        }
        let word = try row(text: "x")
        #expect(shown([word, blank, blank]) == [0])
        #expect(shown([word, background, blank]) == [0, 1])
        #expect(shown([word, inverse, blank]) == [0, 1])
        #expect(shown([word, blank, blank], cursor: TerminalCursor(row: 1, column: 0)) == [0, 1])
        let cells = [
            TerminalPictureCell(text: "A\u{202E}", width: 1, foreground: 0, background: 0, inverse: false),
            TerminalPictureCell(text: " ", width: 1, foreground: 0, background: 0, inverse: false),
        ]
        #expect(RemiTerminalScreenView.styledRowLabel(cells) == RemiDisplayText.escape("A\u{202E}"))
    }

    @Test func reachingTheTopRequestsHistoryButLoadingPreventsASecondRequest() async throws {
        for loading in [false, true] {
            let history = TerminalHistoryDisplay(viewId: Self.screen.viewId, generation: 2,
                                                 canReadEarlier: true, loading: loading)
            var intents: [Bool] = []
            let view = render(RemiTerminalScreenView(snapshot: Self.screen, history: history) {
                intents.append($0)
            }, .light, CGSize(width: 440, height: 120))
            defer { view.close() }
            try await view.settle()
            #expect(intents.isEmpty)
            try view.scrollToTop()
            try await view.settle()
            #expect(intents == (loading ? [] : [true]))
        }
    }

    @Observable final class ScrollingScreen {
        var snapshot = TerminalRenderTests.screen
        var history = TerminalHistoryDisplay(viewId: TerminalRenderTests.screen.viewId, generation: 2, canReadEarlier: false)
    }

    private struct ScrollProbe: View {
        let screen: ScrollingScreen
        var body: some View { RemiTerminalScreenView(snapshot: screen.snapshot, history: screen.history) }
    }

    @Test func firstHistoryPageAnchorsTheFirstLiveRow() async throws {
        let screen = ScrollingScreen()
        let view = render(ScrollProbe(screen: screen), .light, CGSize(width: 440, height: 120))
        defer { view.close() }
        try await view.settle()
        #expect(try abs(view.scrollDistances().fromBottom) <= 1)
        let plain = try TerminalPictureRow(
            WireJSON.parse(#"{"text":"history","geometry":"","palette":"","runs":""}"#), columns: screen.snapshot.columns)
        screen.history.rows = (30..<60).map { .init(id: $0, picture: plain) }
        try await view.settle()
        let offset = try view.scrollDistances()
        let font = RemiTerminalScreenView.fontSize(width: 440, columns: screen.snapshot.columns, preferred: 13, minimum: 11)
        let historyHeight = CGFloat(screen.history.rows.count) * (font * 1.35).rounded(.up)
        #expect(abs(offset.fromTop - historyHeight) <= 2, "Live row anchor: \(offset), history height: \(historyHeight)")
        try view.scrollToTop()
        try await view.settle()
        screen.history.rows.insert(contentsOf: (15..<30).map { .init(id: $0, picture: plain) }, at: 0)
        try await view.settle()
        let earlier = try view.scrollDistances()
        #expect(abs(earlier.fromTop - historyHeight / 2) <= 2, "Previous oldest row anchor: \(earlier)")
    }

    @Test func theLiveBottomAnchorFollowsViewportSizeChangesWhileHistoryIsEmpty() async throws {
        let screen = ScrollingScreen()
        let view = render(ScrollProbe(screen: screen), .light, CGSize(width: 440, height: 120))
        defer { view.close() }
        try await view.settle()
        let before = try view.scrollDistances()
        #expect(before.fromTop > 0 && abs(before.fromBottom) <= 1)
        let snapshot = screen.snapshot
        screen.snapshot = SessionTerminalSnapshot(
            header: snapshot.header, requestId: snapshot.requestId, viewId: snapshot.viewId,
            revision: snapshot.revision + 1, columns: snapshot.columns, rows: snapshot.rows,
            lines: Array(repeating: "live", count: snapshot.rows), cursor: nil)
        try await view.settle()
        let after = try view.scrollDistances()
        #expect(after.fromTop > before.fromTop && abs(after.fromBottom) <= 1)
    }

    // MARK: Reasons

    @Test(arguments: TerminalReason.allCases)
    func eachReasonSaysOneThingAndOffersOneStep(_ reason: TerminalReason) async throws {
        for look in Look.allCases {
            let uses = Uses(), view = draw(.iPhone, look, .terminal, pane: .reason(reason), uses: uses)
            try await view.settle()
            try write(view, "reason-\(reason)-\(look.rawValue)")
            #expect(view.shows(reason.title(machine: "Studio")) && view.shows(reason.sentence(machine: "Studio")))
            let setting = view.elements.first { $0.text.contains("terminal_view = true") }
            #expect((setting != nil) == (reason == .viewingOff))
            if let setting { #expect(setting.frame.height >= 24, "Both lines are drawn, not one and an ellipsis") }
            let button = try #require(view.element(reason.action.title))
            #expect(button.isEnabled && button.frame.height >= 44)
            if look == .light, reason.action != .copySetting {
                try await view.press(reason.action.title)
                #expect(uses.acted == [reason.action])
                #expect(uses.openedChat == (reason.action == .openChat ? 1 : 0))
                #expect(view.shows(reason.title(machine: "Studio")) == (reason.action != .openChat))
            }
            view.close()
        }
        if [.viewingOff, .needsEncryption, .unavailable].contains(reason) {
            for device in [Device.iPad, .mac] {
                let view = draw(device, .dark, .terminal, pane: .reason(reason))
                try await view.settle()
                try write(view, "\(device.rawValue)-reason-\(reason)-dark")
                view.close()
            }
        }
    }

    // MARK: A waiting question

    @Test func aLongQuestionTakesTheRoomItNeedsAtTheLargestText() async throws {
        let question = "Allow Claude to run `rsync -a --delete --exclude .git --exclude node_modules ~/remi/ studio:/Volumes/S1/backup/remi/` "
            + "and after that `git push --force-with-lease origin feature/session-controls` in this repository?"
        var heights: [CGFloat] = []
        for look in [Look.light, .largest] {
            let view = draw(.iPhone, look, .terminal, question: question)
            try await view.settle()
            heights.append(try #require(view.elements.first { $0.text == question }).frame.height)
            // The hint under it says the same, and took five lines from it on the iPhone.
            #expect(view.elements.contains { $0.text.contains(ComposerCopy.waitingPrompt) } == (look == .light))
            view.close()
        }
        // macOS draws both at the same size: one line, and then all four that the question has.
        #expect(heights[1] >= heights[0] * 3.5, "\(heights)")
    }

    @Test(arguments: Look.allCases)
    func aWaitingQuestionShowsOneLineAndAnswerGoesToChat(_ look: Look) async throws {
        let question = "Allow Claude to run `git push --force-with-lease origin feature/one` in this repository?"
        for device in [Device.iPhone, .mac] {
            let view = draw(device, look, .terminal, question: question)
            try await view.settle()
            try write(view, "\(device.rawValue)-question-\(look.rawValue)")
            #expect(view.shows(question) && view.shows("Terminal, view only"))
            try await view.press("Answer")
            #expect(!view.shows("Terminal, view only") && view.element("Answer") == nil)
            view.close()
        }
    }

    // MARK: Interactive terminal input UI and Escape priority (I3)

    @MainActor @Observable
    final class InteractiveTerminalBox {
        var state = TerminalInputState(supportsInput: true, temporarilyUnlocked: false, notice: nil)
        var sent: [Data] = []
    }

    private struct InteractiveEscapeSession: View {
        let box: InteractiveTerminalBox
        let uses: Uses
        var inlineConfirm = false
        @State var chosen: RemiSessionView = .terminal
        @State var inlineCancelled = false

        var body: some View {
            let sessionTerminal = RemiSessionTerminal(
                machineName: "Studio",
                pane: { .picture(TerminalRenderTests.screen, staleSince: nil) },
                open: { uses.opened.insert($0); uses.opens += 1 },
                leave: { if uses.opened.remove($0) != nil { uses.left += 1 } },
                act: { uses.acted.append($0) },
                inputState: { box.state },
                setTemporarilyUnlocked: { box.state.temporarilyUnlocked = $0 },
                sendInput: { box.sent.append($0); return true }
            )
            VStack(spacing: 0) {
                if chosen == .terminal {
                    RemiTerminalPaneView(terminal: sessionTerminal, onOpenChat: { chosen = .chat })
                } else {
                    Text("Returned to chat")
                }
                if inlineConfirm && !inlineCancelled {
                    Text("Confirm cancel active")
                        .remiEscapeCancels(true) { inlineCancelled = true }
                }
            }
            .remiEscapeReturnsToChat(chosen == .terminal) { chosen = .chat }
        }
    }

    @Test func interactiveTerminalUnlockBannerSpecialKeysAndLock() async throws {
        let suite = "TerminalRenderTests.unlock.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(false, forKey: RemiTerminalInputPreference.key)

        // 1. Without terminal_input support: no Enable input button, no banner, no special keys.
        let unsupported = render(
            RemiTerminalPaneContent(
                pane: .picture(Self.screen, staleSince: nil),
                machineName: "Studio",
                act: { _ in },
                inputState: TerminalInputState(supportsInput: false),
                canUseInput: false,
                inputActive: false
            ).defaultAppStorage(defaults),
            .light, CGSize(width: 700, height: 520)
        )
        try await unsupported.settle()
        #expect(unsupported.shows("View only"))
        #expect(unsupported.element("Enable terminal input for this session") == nil)
        #expect(!unsupported.shows(RemiTerminalPaneContent.cautionCopy))
        unsupported.close()

        // 2. With terminal_input support (global Off): Enable input -> banner + Lock + special keys -> Lock.
        let box = InteractiveTerminalBox(), uses = Uses()
        let view = render(
            InteractiveEscapeSession(box: box, uses: uses).defaultAppStorage(defaults),
            .light, CGSize(width: 760, height: 560)
        )
        defer { view.close() }
        try await view.settle()
        #expect(view.shows("View only"))
        #expect(!view.shows(RemiTerminalPaneContent.cautionCopy))
        let enableButton = try #require(view.element("Enable terminal input for this session"))
        #expect(enableButton.isEnabled)

        try await view.press("Enable terminal input for this session")
        #expect(box.state.temporarilyUnlocked)
        #expect(view.shows(RemiTerminalPaneContent.cautionCopy))
        #expect(view.element("Lock terminal to read-only") != nil)

        try await view.press("Control C")
        try await view.press("Tab")
        try await view.press("Enter")
        #expect(box.sent == [Data([0x03]), Data([0x09]), Data([0x0D])])

        // Focused interactive terminal intercepts Escape and sends 0x1B instead of returning to Chat.
        try view.pressEscape()
        try await view.settle()
        #expect(box.sent.last == Data([0x1B]))
        #expect(!view.shows("Returned to chat"))

        // Locking returns to read-only, hides banner/keys, and Escape returns to Chat.
        try await view.press("Lock terminal to read-only")
        #expect(!box.state.temporarilyUnlocked)
        #expect(!view.shows(RemiTerminalPaneContent.cautionCopy))
        try view.pressEscape()
        try await view.settle()
        #expect(view.shows("Returned to chat"))
    }

    @Test func inlineConfirmationStillCancelsAheadOfInteractiveTerminalEscape() async throws {
        let suite = "TerminalRenderTests.confirm.\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(false, forKey: RemiTerminalInputPreference.key)

        let box = InteractiveTerminalBox(), uses = Uses()
        let view = render(
            InteractiveEscapeSession(box: box, uses: uses, inlineConfirm: true).defaultAppStorage(defaults),
            .light, CGSize(width: 760, height: 560)
        )
        defer { view.close() }
        try await view.settle()
        try await view.press("Enable terminal input for this session")
        #expect(view.shows("Confirm cancel active"))

        try view.pressEscape()
        try await view.settle()
        #expect(!view.shows("Confirm cancel active"))
        #expect(box.sent.isEmpty, "Inline confirmation must consume Escape ahead of terminal input")
        #expect(!view.shows("Returned to chat"))
    }

    @Test(arguments: Look.allCases)
    func globalTerminalInputBannerShowsAlwaysOnIndicator(_ look: Look) async throws {
        let suite = "TerminalRenderTests.global.\(look.rawValue).\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set(true, forKey: RemiTerminalInputPreference.key)

        let box = InteractiveTerminalBox(), uses = Uses()
        box.state = TerminalInputState(supportsInput: true, temporarilyUnlocked: false, notice: "Terminal input is busy.")
        let view = render(
            InteractiveEscapeSession(box: box, uses: uses).defaultAppStorage(defaults),
            look, CGSize(width: 390, height: 640)
        )
        defer { view.close() }
        try await view.settle()
        #expect(view.shows(RemiTerminalPaneContent.cautionCopy))
        #expect(view.shows("Always on in Preferences"))
        #expect(view.shows("Terminal input is busy."))
        #expect(view.element("Lock terminal to read-only") == nil)
    }

    @Test func expiredInputNoticeRendersDuringStaleReopenWindow() async throws {
        let view = render(
            RemiTerminalPaneContent(
                pane: .picture(Self.screen, staleSince: Date().addingTimeInterval(-2)),
                machineName: "Studio",
                act: { _ in },
                inputState: TerminalInputState(
                    supportsInput: true, temporarilyUnlocked: false, notice: "Terminal view expired."
                ),
                canUseInput: false,
                inputActive: false
            ),
            .light, CGSize(width: 700, height: 520)
        )
        defer { view.close() }
        try await view.settle()
        #expect(view.shows("Terminal view expired."))
        #expect(!view.shows(RemiTerminalPaneContent.cautionCopy))
    }
}
#endif
