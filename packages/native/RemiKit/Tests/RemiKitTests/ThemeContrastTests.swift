import Foundation
import SwiftUI
import Testing
@testable import RemiUI

/// Contrast as the Web Content Accessibility Guidelines (WCAG) 2 define it.
enum Contrast {
    static func luminance(_ red: Double, _ green: Double, _ blue: Double) -> Double {
        func linear(_ value: Double) -> Double {
            let value = min(max(value, 0), 1)
            return value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
    }

    /// The colors as they are drawn: each layer over the ones before it, the first one opaque.
    @MainActor static func drawn(_ layers: [Color], _ scheme: ColorScheme, _ contrast: ColorSchemeContrast = .standard) -> (Double, Double, Double) {
        var environment = EnvironmentValues()
        environment.colorScheme = scheme
        environment._colorSchemeContrast = contrast
        return layers.reduce((0, 0, 0)) { below, layer in
            let color = layer.resolve(in: environment)
            let alpha = Double(color.opacity)
            return (Double(color.red) * alpha + below.0 * (1 - alpha),
                    Double(color.green) * alpha + below.1 * (1 - alpha),
                    Double(color.blue) * alpha + below.2 * (1 - alpha))
        }
    }

    @MainActor static func ratio(_ mark: Color, on layers: [Color], _ scheme: ColorScheme, _ contrast: ColorSchemeContrast = .standard) -> Double {
        let back = drawn(layers, scheme, contrast), front = drawn(layers + [mark], scheme, contrast)
        let values = [luminance(back.0, back.1, back.2), luminance(front.0, front.1, front.2)].sorted()
        return (values[1] + 0.05) / (values[0] + 0.05)
    }
}

/// Each color that text or a mark has, on each background that the views put it on.
/// On the main actor, because AppKit resolves a color with a light and a dark value there.
@MainActor struct ThemeContrastTests {
    enum Need: Double, Sendable { case text = 4.5, mark = 3 }

    struct Pair: Sendable, CustomTestStringConvertible {
        let name: String
        let color: Color
        /// Over the page, from the back to the front.
        var layers: [Color] = []
        let need: Need
        var testDescription: String { name }
    }

    private typealias Token = RemiTheme.Color

    nonisolated static let pairs = [
        // Solid attention fills: the one-time yes, Submit, counts, "Needs you", Send.
        Pair(name: "ink on attention", color: Token.attentionInk, layers: [Token.attention], need: .text),
        // The question card, which is `surface` on the page.
        Pair(name: "question text", color: .primary, layers: [Token.surface], need: .text),
        Pair(name: "No and a lasting permission", color: .primary, layers: [Token.surface, Token.elevatedSurface], need: .text),
        Pair(name: "too long an answer", color: Token.failure, layers: [Token.surface], need: .text),
        // Washes of the attention color keep the text color.
        Pair(name: "text on a message bubble", color: .primary, layers: [Token.attentionWash], need: .text),
        Pair(name: "text on the open conversation", color: .primary, layers: [Token.activityWash], need: .text),
        Pair(name: "selected Board filter and its count", color: .primary, layers: [Token.attention.opacity(0.35)], need: .text),
        Pair(name: "Board filter for what needs you", color: .primary, layers: [Token.attention.opacity(0.18)], need: .text),
        Pair(name: "label of a prominent button", color: .white, layers: [Token.accentFill], need: .text),
        // Not on `surface` over the Mac's dark gray: there no fill has 3 to 1 around it and 4.5 to 1
        // under white, so a panel with such a button is on the page color.
        Pair(name: "prominent button on the page", color: Token.accentFill, need: .mark),
        Pair(name: "prominent button on the notification banner", color: Token.accentFill, layers: [Token.accentText.opacity(0.08)], need: .mark),
        // A choice of a form.
        Pair(name: "chosen answer", color: .primary, layers: [Token.surface, Token.accentWash], need: .text),
        Pair(name: "second line of an answer", color: Token.answerDetail, layers: [Token.surface, Token.elevatedSurface], need: .text),
        Pair(name: "second line of a chosen answer", color: Token.answerDetail, layers: [Token.surface, Token.accentWash], need: .text),
        Pair(name: "check mark of a chosen answer", color: Token.accentText, layers: [Token.surface, Token.accentWash], need: .mark),
        Pair(name: "edge of a chosen answer", color: Token.accentText, layers: [Token.surface], need: .mark),
        // The green without a fill.
        Pair(name: "accent text", color: Token.accentText, need: .text),
        Pair(name: "accent text on a surface", color: Token.accentText, layers: [Token.surface], need: .text),
        Pair(name: "working mark in its badge", color: Token.accentText, layers: [Token.activityWash], need: .mark),
        Pair(name: "working mark on a tile", color: Token.accentText, layers: [Token.surface], need: .mark),
        Pair(name: "ring of the needs-you mark on its tile", color: Token.accentText, layers: [Token.attentionWash], need: .mark),
        Pair(name: "accent mark on a selected row", color: Token.accentText, layers: [Token.elevatedSurface], need: .mark),
        // Caution is a mark; failure is also a sentence.
        Pair(name: "caution", color: Token.caution, need: .mark),
        Pair(name: "caution on a surface", color: Token.caution, layers: [Token.surface], need: .mark),
        Pair(name: "caution on an elevated surface", color: Token.caution, layers: [Token.elevatedSurface], need: .mark),
        Pair(name: "failure", color: Token.failure, need: .text),
    ]

    nonisolated struct Appearance: Sendable, CustomTestStringConvertible {
        let scheme: ColorScheme
        let contrast: ColorSchemeContrast
        var testDescription: String { "\(scheme), \(contrast) contrast" }
        /// The page is black on the phone in dark, and a dark gray on the Mac.
        var pages: [Color] { scheme == .dark ? [.black, Color(red: 30 / 255, green: 30 / 255, blue: 30 / 255)] : [.white] }
    }

    nonisolated static let appearances = [ColorScheme.light, .dark].flatMap { scheme in
        [ColorSchemeContrast.standard, .increased].map { Appearance(scheme: scheme, contrast: $0) }
    }

    @Test(arguments: pairs, appearances) func everyPairCanBeRead(_ pair: Pair, _ appearance: Appearance) {
        for page in appearance.pages {
            let ratio = Contrast.ratio(pair.color, on: [page] + pair.layers, appearance.scheme, appearance.contrast)
            #expect(ratio >= pair.need.rawValue, "\(pair.name) in \(appearance) is \(ratio) to 1")
        }
    }

    /// At standard contrast lime is faint on a light page, by the owner's choice; see `attentionOutline`.
    @Test(arguments: [ColorScheme.light, .dark]) func increaseContrastGivesRealLines(_ scheme: ColorScheme) {
        for page in Appearance(scheme: scheme, contrast: .increased).pages {
            #expect(Contrast.ratio(Token.attentionOutline(.increased), on: [page], scheme, .increased) >= 3)
            #expect(Contrast.ratio(Token.attentionOutline(.increased), on: [page, Token.attentionWash], scheme, .increased) >= 3)
            #expect(Contrast.ratio(Token.answerEdge(.increased), on: [page, Token.surface], scheme, .increased) >= 3)
        }
    }

    /// The measure itself: what the question card had before is far below the limit.
    @Test func theMeasureFindsInkOnADarkWash() {
        let layers = [Color.black, Token.attention.opacity(0.16)]
        #expect(Contrast.ratio(Token.attentionInk, on: layers, .dark) < 1.5)
        #expect(abs(Contrast.ratio(.black, on: [.white], .light) - 21) < 0.01)
    }

    @Test func surfacesAreVisibleInDarkAndUnchangedInLight() {
        for (surface, light, dark) in [(Token.surface, 0.055, 0.11), (Token.elevatedSurface, 0.09, 0.17)] {
            let now = Contrast.drawn([.white, surface], .light), before = Contrast.drawn([.white, .primary.opacity(light)], .light)
            #expect(abs(now.0 - before.0) < 0.002)
            #expect(abs(Contrast.drawn([.black, surface], .dark).0 - dark) < 0.002)
        }
    }

    @Test(arguments: ["Mac", "iPhone"]) func theAccentColorAssetIsTheToken(_ app: String) throws {
        struct Asset: Decodable {
            struct Entry: Decodable {
                struct Appearance: Decodable { let value: String }
                struct Value: Decodable { let components: [String: String] }
                let appearances: [Appearance]?
                let color: Value
            }
            let colors: [Entry]
        }
        let file = NativeSources.root.appendingPathComponent("\(app)/Assets.xcassets/AccentColor.colorset/Contents.json")
        let colors = try JSONDecoder().decode(Asset.self, from: Data(contentsOf: file)).colors
        #expect(colors.count == 2)
        for entry in colors {
            let token = Contrast.drawn([Token.accentText], entry.appearances?.first?.value == "dark" ? .dark : .light)
            for (name, value) in [("red", token.0), ("green", token.1), ("blue", token.2)] {
                let component = try #require(entry.color.components[name].flatMap(Double.init))
                #expect(abs(component - value) < 0.003, "\(app) \(name)")
            }
        }
    }
}

/// The Swift source of the apps and of the package, by path from `packages/native`.
enum NativeSources {
    static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()

    static let all: [String: String] = {
        var found: [String: String] = [:]
        for folder in ["RemiKit/Sources", "Mac", "iPhone"] {
            let base = root.appendingPathComponent(folder)
            for case let file as URL in FileManager.default.enumerator(at: base, includingPropertiesForKeys: nil) ?? .init()
            where file.pathExtension == "swift" {
                found[folder + file.path.dropFirst(base.path.count)] = try? String(contentsOf: file, encoding: .utf8)
            }
        }
        return found
    }()
}

/// `attentionInk` is near black in dark too, so it is only for a solid `attention` fill.
struct AttentionInkTests {
    private static let ui = "RemiKit/Sources/RemiUI/"

    /// How often a file may use the ink, and what is filled there.
    static let solidFills: [String: (count: Int, fill: String)] = [
        ui + "QuestionCard.swift": (3, "the one-time yes with its detail, and Submit when the form is complete"),
        ui + "Rows.swift": (1, "the question count of a machine"),
        ui + "StatusBadge.swift": (2, "the Needs you badge, and the question count that the lists share"),
        ui + "BoardTile.swift": (1, "the button that says how many questions wait"),
        ui + "Composer.swift": (1, "Send, on glass with the attention tint"),
        ui + "RemiImageAttachmentControl.swift": (1, "Add to draft"),
        ui + "Components/RelayNotificationPanel.swift": (1, "the circle of the header"),
        "Mac/MacLiveNeedsYouMenu.swift": (3, "a machine's state when it is not connected, the header's circle and its count"),
        "iPhone/PhoneDrawerView.swift": (1, "the question count of a row"),
        "iPhone/PhoneMachineStrip.swift": (1, "the question count of a machine"),
    ]

    private static func lines(of source: String, with text: String) -> [String] {
        source.components(separatedBy: "\n").filter {
            $0.contains(text) && !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//")
        }
    }

    @Test func inkIsOnlyOnSolidFills() {
        #expect(NativeSources.all.count > 150)
        for (path, source) in NativeSources.all where path != Self.ui + "Theme.swift" {
            let uses = Self.lines(of: source, with: "attentionInk").count
            #expect(uses == Self.solidFills[path]?.count ?? 0,
                    "\(path) uses attentionInk \(uses) times. It needs a solid attention fill, and a line in this test; without a fill use accentText or the primary color.")
        }
    }

    /// Without a tint the fill is the accent color, which is too light for the white label in dark.
    @Test func everyProminentButtonHasAFillForItsLabel() {
        var found = 0
        for (path, source) in NativeSources.all {
            let lines = source.components(separatedBy: "\n")
            for (index, line) in lines.enumerated() where line.contains("Prominent)") && line.contains("buttonStyle(") {
                found += 1
                #expect(lines[index + 1].contains(".tint(RemiTheme.Color.accentFill)")
                    // Add to draft: lime, with the ink on the line after it.
                    || (lines[index + 1].contains(".tint(RemiTheme.Color.attention)") && lines[index + 2].contains("attentionInk")),
                    "\(path):\(index + 1) needs .tint(RemiTheme.Color.accentFill)")
            }
        }
        #expect(found > 20)
    }

    /// What is behind a button with `accentFill` in the source: the backgrounds of the views around it,
    /// up to the end of its member, also where a modifier of the same file draws them.
    static func backgrounds(behind index: Int, in lines: [String]) -> [String] {
        var depth = 0, outermost = 0, followsBrace = false
        var found: [String] = []
        for line in lines[(index + 1)...] {
            let text = line.trimmingCharacters(in: .whitespaces)
            if text.hasPrefix("//") { continue }
            let before = depth
            depth += text.count { $0 == "{" || $0 == "(" } - text.count { $0 == "}" || $0 == ")" }
            if depth < outermost {
                outermost = depth
                followsBrace = true
            } else if before == outermost, followsBrace {
                // The modifiers right after the closing brace are those of the view around the button.
                if text.hasPrefix(".background") { found.append(text) }
                if text.hasPrefix(".modifier("), let name = text.dropFirst(10).split(separator: "(").first,
                   let start = lines.firstIndex(where: { $0.contains("struct \(name): ViewModifier") }) {
                    found += lines[start...].prefix { $0 != "}" }.map { $0.trimmingCharacters(in: .whitespaces) }
                        .filter { $0.hasPrefix(".background") }
                }
                if !text.hasPrefix(".") { followsBrace = false }
            }
            if line == "    }" { break }
        }
        return found
    }

    @Test func aProminentFillLiesOnThePageColor() {
        var places = 0
        var behind: [String: [String]] = [:]
        for (path, source) in NativeSources.all {
            let lines = source.components(separatedBy: "\n")
            for (index, line) in lines.enumerated() where line.contains(".tint(RemiTheme.Color.accentFill)") {
                places += 1
                behind[path, default: []] += Self.backgrounds(behind: index, in: lines)
                for background in Self.backgrounds(behind: index, in: lines) {
                    // The banner's faint wash is in the pair table.
                    #expect(background.hasPrefix(".background(.background") || background == ".background(Color.accentColor.opacity(0.08))",
                            "\(path):\(index + 1) has \(background) behind it")
                }
            }
        }
        #expect(places > 20)
        // Found where there is one to find, so that the scan is not blind there.
        for path in [Self.ui + "RemiFileDownloadView.swift", Self.ui + "Components/RelayNotificationPanel.swift",
                     "iPhone/PairingScannerSheet.swift", "Mac/MacNotificationPermissionBanner.swift"] {
            #expect(behind[path]?.isEmpty == false, "\(path)")
        }
    }

    /// Lime without a fill behind it cannot be seen on a light page.
    @Test func attentionIsNeverTheColorOfAGlyph() {
        for (path, source) in NativeSources.all {
            for line in Self.lines(of: source, with: "foregroundStyle(") {
                #expect(line.range(of: #"foregroundStyle\(.*Color\.attention\b"#, options: .regularExpression) == nil, "\(path): \(line)")
            }
        }
    }
}
