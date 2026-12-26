import SwiftUI

extension EnvironmentValues {
    /// Draws the message box without glass, as Reduce Transparency does. That system value cannot be
    /// set from code, and glass leaves nothing in a picture that is taken without a window on screen.
    @Entry var remiOpaqueSurfaces = false
}

/// Shared visual tokens for Remi's native apps.
///
/// The attention color is reserved for moments where an agent needs the person.
/// Running work uses `accentText`, a deeper green of the same hue; connectivity uses neutral
/// system colors so the interface stays calm.
public enum RemiTheme {
    public enum Color {
        public static let attention = SwiftUI.Color(
            red: 201.0 / 255.0,
            green: 235.0 / 255.0,
            blue: 74.0 / 255.0
        )
        /// A very pale pastel wash of the attention color for large surfaces (a message bubble):
        /// the saturated lime is for small marks only, because a big lime fill tires the eye.
        public static let attentionWash = attention.opacity(0.12)
        /// Text and symbols on a solid `attention` fill, and nowhere else: it is near black in dark
        /// too, so on a wash or on the page it cannot be read. `AttentionInkTests` lists the places.
        public static let attentionInk = SwiftUI.Color(
            red: 26.0 / 255.0,
            green: 28.0 / 255.0,
            blue: 10.0 / 255.0
        )
        /// The green of the attention hue that can be read without a fill: links, checkmarks and the
        /// working mark. The apps' accent color assets hold the same pair.
        public static let accentText = adaptive(light: rgb(0x3E7018), dark: rgb(0x9ECC73))
        /// The fill of a prominent button. The system writes its label in white, which cannot be read
        /// on the dark value of `accentText`. It belongs on the page color: on `surface` over the dark
        /// gray page of the Mac no fill has 3 to 1 around it and 4.5 to 1 under white.
        public static let accentFill = adaptive(light: rgb(0x3E7018), dark: rgb(0x4A841D))
        /// A chosen answer of a form, under text in the primary color and an `accentText` check mark.
        public static let accentWash = accentText.opacity(0.16)
        /// The outline of a Board tile that needs the person. Lime is faint on a light page, and that is
        /// the approved look: the tile's dot, "Waiting for you" and the question say the same. With
        /// Increase Contrast it is the darker green in light.
        public static func attentionOutline(_ contrast: ColorSchemeContrast) -> SwiftUI.Color {
            contrast == .increased ? strongOutline : attention
        }
        private static let strongOutline = adaptive(light: rgb(0x3E7018), dark: rgb(0xC9EB4A))
        /// The second line of an answer. The system's secondary color is too faint on these fills in dark.
        public static let answerDetail = adaptive(light: Native(white: 0, alpha: 0.65), dark: white(0.8))
        /// The edge of an answer that is not chosen; a real line with Increase Contrast.
        public static func answerEdge(_ contrast: ColorSchemeContrast) -> SwiftUI.Color {
            contrast == .increased ? SwiftUI.Color.primary.opacity(0.7) : hairline
        }
        /// A warning mark. Marks only; the sentence beside it keeps the text color.
        public static let caution = adaptive(light: rgb(0xB05400), dark: rgb(0xFF9E33))
        /// A failure mark or message, and destructive words.
        public static let failure = adaptive(light: rgb(0xC41F1A), dark: rgb(0xFF736B))
        /// A faint wash of the attention hue behind the working mark and the open conversation.
        public static let activityWash = attention.opacity(0.15)
        /// A faint wash of the attention hue over the system sidebar material, so the iPad sidebar
        /// reads as Remi's and not as the system's blue-gray.
        public static let sidebarTint = attention.opacity(0.07)
        /// Dark needs more white than light needs black: 5.5 percent white can hardly be seen.
        public static let surface = adaptive(light: primary(0.055), dark: white(0.11))
        public static let elevatedSurface = adaptive(light: primary(0.09), dark: white(0.17))
        public static let hairline = SwiftUI.Color.primary.opacity(0.13)

        #if canImport(AppKit)
        private typealias Native = NSColor
        /// The system's own primary color is 85 percent black on the Mac.
        private static let primaryOpacity: CGFloat = 0.85
        #else
        private typealias Native = UIColor
        private static let primaryOpacity: CGFloat = 1
        #endif

        private static func rgb(_ hex: Int) -> Native {
            Native(red: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255,
                   blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
        }

        /// `Color.primary.opacity(_:)` as it is in light.
        private static func primary(_ opacity: CGFloat) -> Native {
            Native(red: 0, green: 0, blue: 0, alpha: primaryOpacity * opacity)
        }

        private static func white(_ opacity: CGFloat) -> Native {
            Native(red: 1, green: 1, blue: 1, alpha: opacity)
        }

        private static func adaptive(light: Native, dark: Native) -> SwiftUI.Color {
            #if canImport(AppKit)
            SwiftUI.Color(nsColor: NSColor(name: nil) {
                $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            })
            #else
            SwiftUI.Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? dark : light })
            #endif
        }
    }

    public enum Typography {
        public static let eyebrow: Font = .caption2.weight(.bold)
        public static let cardTitle: Font = .headline
        public static let body: Font = .body
        public static let metadata: Font = .caption
        public static let code: Font = .system(.caption, design: .monospaced)
    }

    public enum Spacing {
        public static let xxxs: CGFloat = 2
        public static let xxs: CGFloat = 4
        public static let xs: CGFloat = 8
        public static let s: CGFloat = 12
        public static let m: CGFloat = 16
        public static let l: CGFloat = 24
        public static let xl: CGFloat = 32
        public static let xxl: CGFloat = 48
    }

    public enum Radius {
        public static let compact: CGFloat = 8
        public static let control: CGFloat = 12
        public static let card: CGFloat = 20
    }

    public enum Motion {
        public static let quick = Animation.snappy(duration: 0.18)
        public static let standard = Animation.snappy(duration: 0.28)
    }

    public enum Size {
        public static let minimumTapTarget: CGFloat = 44
        public static let statusDot: CGFloat = 7
        /// The widest a column of reading or answering content grows on a wide canvas.
        public static let readableContentWidth: CGFloat = 720
        /// The width of the persistent sidebar at regular width.
        public static let sidebarWidth: CGFloat = 340
    }
}
