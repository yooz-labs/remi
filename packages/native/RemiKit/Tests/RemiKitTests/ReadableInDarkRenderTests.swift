#if os(macOS)
import AppKit
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

/// Draws the question card and the Board tile in light, dark and the largest text size, measures the
/// words on their buttons in the picture, and presses each answer. With `REMI_DARK_RENDER_DIR` set it
/// also writes the pictures there. No window is ever on a screen.
@MainActor @Suite(.serialized)
struct ReadableInDarkRenderTests {
    enum Look: String, CaseIterable, Sendable {
        case light, dark, largeLight = "large-light", largeDark = "large-dark"
        case contrastLight = "contrast-light", contrastDark = "contrast-dark"
        var scheme: ColorScheme { [.light, .largeLight, .contrastLight].contains(self) ? .light : .dark }
        var typeSize: DynamicTypeSize { [.largeLight, .largeDark].contains(self) ? .accessibility5 : .large }
        var contrast: ColorSchemeContrast { [.contrastLight, .contrastDark].contains(self) ? .increased : .standard }
    }

    struct Card: Sendable, CustomTestStringConvertible {
        let name: String
        let model: RemiQuestionCardModel
        var testDescription: String { name }
    }

    nonisolated static let cards = [
        Card(name: "permission", model: RemiPreviewData.standingGrantQuestion),
        Card(name: "choices", model: RemiPreviewData.multipleChoiceQuestion),
        Card(name: "plan", model: RemiPreviewData.planQuestion),
        Card(name: "form", model: RemiPreviewData.askUserQuestion),
        Card(name: "terminal-only", model: RemiPreviewData.terminalOnlyQuestion),
    ]

    private final class Answers {
        var sent: [String] = []
        var forms: [[RemiQuestionStepSelection]] = []
    }

    private func draw(_ view: some View, _ look: Look, size: CGSize) -> RenderedView {
        RenderedView(view.padding(16).frame(maxHeight: .infinity, alignment: .top).dynamicTypeSize(look.typeSize)
                         // As in the window that a person works in, where buttons have their tint.
                         .environment(\.controlActiveState, .key),
                     size: size, scheme: look.scheme, contrast: look.contrast)
    }

    private func write(_ bitmap: NSBitmapImageRep, _ name: String) throws {
        guard let directory = ProcessInfo.processInfo.environment["REMI_DARK_RENDER_DIR"] else { return }
        try #require(bitmap.representation(using: .png, properties: [:]))
            .write(to: URL(fileURLWithPath: directory).appendingPathComponent(name + ".png"))
    }

    /// Where the main label of an answer is, without its second text: that one can be read while the
    /// label cannot. The tag is at the end of the row, or under the label at the largest sizes.
    private func labelArea(of option: RemiQuestionOption, in button: CGRect, _ look: Look) -> CGRect {
        let hasTag = option.role == .allow || option.grantsForSession
        var area = button
        if option.detail != nil || (hasTag && look.typeSize.isAccessibilitySize) {
            area = CGRect(x: area.minX, y: area.midY, width: area.width, height: area.height / 2)
        }
        if hasTag, !look.typeSize.isAccessibilitySize { area.size.width -= 100 }
        // Clear of the edge, which is dark or light itself and comes further in at the round corners.
        return area.insetBy(dx: 10, dy: 4)
    }

    /// The two lines of a choice in a form, without its check mark at the end.
    private func choiceLines(_ choice: CGRect) -> (title: CGRect, detail: CGRect) {
        let words = CGRect(x: choice.minX + 10, y: choice.minY, width: choice.width - 60, height: choice.height)
        let (bottom, top) = words.divided(atDistance: words.height / 2, from: .minYEdge)
        return (top.insetBy(dx: 0, dy: 4), bottom.insetBy(dx: 0, dy: 4))
    }

    @Test(arguments: cards, Look.allCases) func everyAnswerCanBeRead(_ card: Card, _ look: Look) async throws {
        let answers = Answers()
        let view = draw(RemiQuestionCard(model: card.model, onAnswer: { answers.sent.append($0) },
                                         onSubmit: { answers.forms.append($0) }, onCancel: {}),
                        look, size: CGSize(width: 390, height: look.typeSize.isAccessibilitySize ? 720 : 460))
        defer { view.close() }
        try await view.settle()
        let bitmap = try view.bitmap()
        try write(bitmap, "question-\(card.name)-\(look.rawValue)")
        let buttons = view.elements.filter { $0.role == NSAccessibility.Role.button.rawValue && $0.isEnabled && $0.text != "Cancel" }
        #expect(buttons.count == card.model.options.count)
        for option in card.model.options {
            let button = try #require(buttons.first { $0.text.hasPrefix(option.label) })
            let ratio = try view.contrast(bitmap, in: labelArea(of: option, in: button.frame, look), inset: 0)
            #expect(ratio >= 4.5, "\(option.label) is \(ratio) to 1 in \(look.rawValue)")
        }
        // The answer is the option's own, whatever its color.
        for option in card.model.options { try #require(buttons.first { $0.text.hasPrefix(option.label) }).press() }
        #expect(answers.sent == card.model.options.map(\.id))
    }

    @Test(arguments: Look.allCases) func aCompleteFormCanBeSubmitted(_ look: Look) async throws {
        let answers = Answers()
        let view = draw(RemiQuestionCard(model: RemiPreviewData.askUserQuestion, onAnswer: { _ in },
                                         onSubmit: { answers.forms.append($0) }, onCancel: {}),
                        look, size: CGSize(width: 390, height: look.typeSize.isAccessibilitySize ? 720 : 460))
        defer { view.close() }
        try await view.settle()
        func choice() throws -> RenderedView.Element {
            try #require(view.elements.first { $0.text.hasPrefix("Question cards") && $0.role != NSAccessibility.Role.staticText.rawValue },
                         "\(view.elements.map { ($0.role, $0.text) })")
        }
        func expectReadable(_ state: String) throws {
            let bitmap = try view.bitmap(), lines = choiceLines(try choice().frame)
            for (line, area) in [("title", lines.title), ("detail", lines.detail)] {
                let ratio = try view.contrast(bitmap, in: area, inset: 0)
                #expect(ratio >= 4.5, "The \(line) \(state) is \(ratio) to 1 in \(look.rawValue)")
            }
        }
        let atRest = try choice().frame
        #expect(view.element("Submit")?.isEnabled == false)
        try expectReadable("at rest")
        try choice().press()
        try await view.settle()
        let bitmap = try view.bitmap()
        #expect(try choice().frame == atRest)
        try expectReadable("when chosen")
        try write(bitmap, "question-form-complete-\(look.rawValue)")
        let submit = try #require(view.element("Submit"))
        #expect(submit.isEnabled)
        #expect(try view.contrast(bitmap, in: submit.frame) >= 4.5)
        submit.press()
        #expect(answers.forms.map { $0.map(\.optionIDs) } == [[["cards"]]])
    }

    private struct Choice<Style: ToggleStyle>: View {
        let style: Style
        @State private var isOn = false

        var body: some View {
            Toggle(isOn: $isOn) { VStack { Text("Question cards"); Text("Optimize the loop") } }.toggleStyle(style)
        }
    }

    /// The choice is drawn here, and for an assistive app it is the system's own toggle.
    @Test func aChoiceIsTheSystemsToggleForVoiceOver() async throws {
        func heard(_ view: RenderedView) async throws -> [String] {
            func toggle() throws -> RenderedView.Element {
                try #require(view.elements.first { $0.text.hasPrefix("Question cards") && $0.role != NSAccessibility.Role.staticText.rawValue })
            }
            try await view.settle()
            let before = try toggle()
            before.press()
            try await view.settle()
            return [before.role, before.text, before.value, try toggle().value]
        }
        let own = draw(Choice(style: QuestionChoiceStyle()), .light, size: CGSize(width: 300, height: 100))
        let system = draw(Choice(style: .button), .light, size: CGSize(width: 300, height: 100))
        defer { own.close(); system.close() }
        let expected = try await heard(system)
        #expect(expected[2] != expected[3])
        #expect(try await heard(own) == expected)
    }

    private struct DrawnChoice: View {
        let onChange: (Bool) -> Void
        @State private var isOn = false

        var body: some View {
            QuestionChoiceButton(isOn: $isOn) { Text("Question cards") }.onChange(of: isOn) { onChange($1) }
        }
    }

    /// The drawn button, without the toggle that VoiceOver meets in its place: its action is what a
    /// click and the Space key do. A window that is never on a screen takes no mouse events.
    @Test(arguments: [true, false]) func theDrawnButtonChangesOnlyAnEnabledChoice(_ isEnabled: Bool) async throws {
        var changes: [Bool] = []
        let view = draw(DrawnChoice { changes.append($0) }.disabled(!isEnabled), .light, size: CGSize(width: 300, height: 100))
        defer { view.close() }
        try await view.settle()
        for _ in 0..<2 {
            let button = try #require(view.element("Question cards"))
            #expect(button.isEnabled == isEnabled)
            button.press()
            try await view.settle()
        }
        #expect(changes == (isEnabled ? [true, false] : []))
    }

    /// The same for the toggle of the assistive app.
    @Test func aDisabledChoiceDoesNotChangeForVoiceOver() async throws {
        let view = draw(Choice(style: QuestionChoiceStyle()).disabled(true), .light, size: CGSize(width: 300, height: 100))
        defer { view.close() }
        func toggle() throws -> RenderedView.Element {
            try #require(view.elements.first { $0.text.hasPrefix("Question cards") && $0.role != NSAccessibility.Role.staticText.rawValue })
        }
        try await view.settle()
        let before = try toggle()
        #expect(!before.isEnabled)
        before.press()
        try await view.settle()
        #expect(try toggle().value == before.value)
    }

    @Test(arguments: Look.allCases) func theQuestionCountCanBeRead(_ look: Look) async throws {
        let view = draw(RemiQuestionCountBadge(count: 3), look, size: CGSize(width: 90, height: 60))
        defer { view.close() }
        try await view.settle()
        // Without its fill the ink would be on the page, which is black in dark.
        let count = try #require(view.elements.first { $0.text == "3" })
        #expect(try view.contrast(try view.bitmap(), in: count.frame, inset: 0) >= 4.5)
    }

    private struct Tiles: View {
        @State private var draft = SessionDraft("Also cover the empty list")
        @FocusState private var focus: String?

        var body: some View {
            VStack(spacing: 12) {
                tile("Fix empty list", .needsYou, questions: 2)
                tile("Release notes", .working)
                tile("Old laptop", .connecting)
            }
        }

        private func tile(_ name: String, _ status: RemiSessionStatus, questions: Int = 0) -> some View {
            RemiBoardTile<EmptyView>(
                session: RemiSessionSummary(
                    id: name, machineName: "Studio", name: name, harness: "codex", project: "atlas-web", status: status,
                    lastMessage: "Reading the list view", openQuestionCount: questions, isLive: true, acceptsTypedChat: true),
                tileKey: name, size: .regular, isPinned: false,
                entries: [.user(id: "u", text: "Fix the empty list."), .agent(id: "a", text: "The list view now loads its rows in pages.")],
                draft: draft, focus: $focus, onOpen: {}, onSend: { _ in true }, onTogglePin: {}, extras: RemiBoardTileExtras())
        }
    }

    private struct AskingTile: View {
        @State private var draft = SessionDraft("")
        @FocusState private var focus: String?

        var body: some View {
            RemiBoardTile(
                session: RemiSessionSummary(
                    id: "asking", machineName: "Studio", name: "Fix empty list", harness: "codex", project: "atlas-web",
                    status: .needsYou, openQuestionCount: 1, isLive: true, acceptsTypedChat: true),
                tileKey: "asking", size: .large, isPinned: false, draft: draft, focus: $focus, onOpen: {},
                onSend: { _ in true }, onTogglePin: {},
                question: RemiQuestionCard(model: RemiPreviewData.standingGrantQuestion, onAnswer: { _ in }, onSubmit: { _ in }, onCancel: {}))
            .background(.background)
            // Whatever this Mac is set to.
            .environment(\._accessibilityReduceMotion, false)
        }
    }

    /// The tile's own tint is behind the card there.
    @Test(arguments: [Look.light, .dark, .contrastLight, .contrastDark]) func answersOnABoardTileCanBeRead(_ look: Look) async throws {
        let view = draw(AskingTile(), look, size: CGSize(width: 420, height: 640))
        defer { view.close() }
        try await view.settle()
        let bitmap = try view.bitmap()
        try write(bitmap, "board-question-\(look.rawValue)")
        if look.contrast == .increased {
            // Across the left edge of the tile, from the page into its wash, in the middle of its height.
            let edge = view.onScreen(CGRect(x: 12, y: 200, width: 8, height: 40))
            #expect(try view.contrast(bitmap, in: edge, inset: 0) >= 3, "The outline is faint in \(look.rawValue)")
        }
        for option in RemiPreviewData.standingGrantQuestion.options {
            let button = try #require(view.elements.first { $0.role == NSAccessibility.Role.button.rawValue && $0.text.hasPrefix(option.label) })
            let ratio = try view.contrast(bitmap, in: labelArea(of: option, in: button.frame, look), inset: 0)
            #expect(ratio >= 4.5, "\(option.label) is \(ratio) to 1 in \(look.rawValue)")
        }
    }

    @Test(arguments: Look.allCases) func boardTilesAreDrawn(_ look: Look) async throws {
        let view = draw(Tiles(), look, size: CGSize(width: 420, height: look.typeSize.isAccessibilitySize ? 1300 : 800))
        defer { view.close() }
        try await view.settle()
        let bitmap = try view.bitmap()
        try write(bitmap, "board-tiles-\(look.rawValue)")
        let waiting = try #require(view.element("2 questions waiting"), "\(view.elements.map(\.text))")
        #expect(try view.contrast(bitmap, in: waiting.frame, inset: 3) >= 4.5)
    }
}
#endif
