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
        var scheme: ColorScheme { self == .light || self == .largeLight ? .light : .dark }
        var typeSize: DynamicTypeSize { self == .light || self == .dark ? .large : .accessibility5 }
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
                     size: size, scheme: look.scheme)
    }

    private func write(_ bitmap: NSBitmapImageRep, _ name: String) throws {
        guard let directory = ProcessInfo.processInfo.environment["REMI_DARK_RENDER_DIR"] else { return }
        try #require(bitmap.representation(using: .png, properties: [:]))
            .write(to: URL(fileURLWithPath: directory).appendingPathComponent(name + ".png"))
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
        for button in buttons {
            let ratio = try view.contrast(bitmap, in: button.frame)
            #expect(ratio >= 4.5, "\(button.text) is \(ratio) to 1 in \(look.rawValue)")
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
        let choice = try #require(view.elements.first { $0.text.hasPrefix("Question cards") && $0.role != NSAccessibility.Role.staticText.rawValue },
                                  "\(view.elements.map { ($0.role, $0.text) })")
        #expect(view.element("Submit")?.isEnabled == false)
        #expect(try view.contrast(try view.bitmap(), in: choice.frame) >= 4.5)
        choice.press()
        try await view.settle()
        let bitmap = try view.bitmap()
        #expect(try view.contrast(bitmap, in: choice.frame) >= 4.5)
        try write(bitmap, "question-form-complete-\(look.rawValue)")
        let submit = try #require(view.element("Submit"))
        #expect(submit.isEnabled)
        #expect(try view.contrast(bitmap, in: submit.frame) >= 4.5)
        submit.press()
        #expect(answers.forms.map { $0.map(\.optionIDs) } == [[["cards"]]])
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
        }
    }

    /// The tile's own tint is behind the card there.
    @Test(arguments: [Look.light, .dark]) func answersOnABoardTileCanBeRead(_ look: Look) async throws {
        let view = draw(AskingTile(), look, size: CGSize(width: 420, height: 640))
        defer { view.close() }
        try await view.settle()
        let bitmap = try view.bitmap()
        try write(bitmap, "board-question-\(look.rawValue)")
        for option in RemiPreviewData.standingGrantQuestion.options {
            let button = try #require(view.elements.first { $0.role == NSAccessibility.Role.button.rawValue && $0.text.hasPrefix(option.label) })
            let ratio = try view.contrast(bitmap, in: button.frame)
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
