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

    /// The session as both screens build it: the bar with the switch, the panes and the message box.
    struct Session: View {
        let device: Device
        let terminal: RemiSessionTerminal
        let question: String?
        let uses: Uses
        /// A field beside the session, as the search of the sessions is.
        var searches = false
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
                            ForEach(RemiPreviewData.transcript) { RemiTranscriptEntryView(entry: $0) }
                        }
                        .padding(RemiTheme.Spacing.m)
                        .remiReadableScrollColumn()
                    }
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
                    rows: [.init(id: 8, picture: text)], canReadEarlier: false, expired: true) : nil
            let terminal = RemiSessionTerminal(
                machineName: "Studio", pane: { .picture(snapshot, staleSince: nil) }, history: { history })
            let deviceSize = device == .iPad ? CGSize(width: 540, height: 820) : device.size
            let view = render(Session(device: device, terminal: terminal, question: "Waiting for your answer",
                                      uses: uses, chosen: .terminal), look, deviceSize)
            try await view.settle()
            #expect(view.shows("Back to live") == scrolled)
            #expect(view.shows("Terminal, view only"))
            try write(view, "\(device.rawValue)-styled-\(scrolled ? "history" : "live")-\(look.rawValue)")
            view.close()
        }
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
}
#endif
