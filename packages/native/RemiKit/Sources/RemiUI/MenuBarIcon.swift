#if canImport(AppKit)
import AppKit

/// The Mac menu bar icon: Remi's own "r" in a rounded square, one color (a template image, so
/// macOS tints it for the light or dark menu bar and for the pressed state). One image for each
/// `RemiMenuBarStatus.Base`:
///
/// - `.unavailable` (no device identity): the system `exclamationmark.triangle` symbol, not the "r".
/// - `.offline` (no machine connected): a dashed outlined square with the "r" at 55% opacity;
///   under Increase Contrast the "r" is drawn at full opacity and the dashes stay.
/// - `.calm` (nothing waiting): a thin outlined square with a filled "r".
/// - `.needsYou` (something needs the person): a filled square with the "r" knocked out, the
///   inverse of `.calm` inside the same border.
///
/// On `.calm` and `.needsYou` only, an observed Level 1 hold on the matched local hub adds a
/// filled dot in the bottom right corner, set apart by a 1 pt ring cleared out of whatever was
/// drawn beneath it. `.offline` and `.unavailable` never show the dot.
///
/// The "r" is the brand mark's own shape (`Mac/Assets.xcassets/MenuBarGlyph.imageset/r-mask.png`,
/// an alpha mask cut from the tinted app icon by `scripts/generate-menubar-mask.py`), not a font,
/// drawn at run time so it is crisp at 1x and 2x. The app supplies the mask from its asset
/// catalog: a missing image there is `nil`, where a missing Swift package resource bundle is a
/// crash.
public enum RemiMenuBarIcon {
    /// The standard menu bar icon canvas.
    public static let size = NSSize(width: 18, height: 18)
    /// The square sits this far inside the canvas, so it is 16pt, about the height of the
    /// system's own glyphs beside it.
    static let squareInset: CGFloat = 1
    /// A thin border: a whole number of pixels at 1x and 2x.
    static let borderWidth: CGFloat = 1
    static let cornerRadius: CGFloat = 4
    /// How much of the square's height the "r" takes: 15% less than 0.66, which read as too large
    /// in the real bar. The mark is square, so this is also its width fraction.
    static let glyphHeightFraction: CGFloat = 0.56

    /// The icon for a state, drawn from `mask` (black with the "r" as its alpha), or `nil` when
    /// the mask has no bitmap.
    public static func image(needsYou: Bool, mask: NSImage) -> NSImage? {
        image(base: needsYou ? .needsYou : .calm, mask: mask)
    }

    public static func image(base: RemiMenuBarStatus.Base, mask: NSImage, holding: Bool = false,
                             increasedContrast: Bool = false) -> NSImage? {
        guard base != .unavailable else {
            return NSImage(systemSymbolName: "exclamationmark.triangle", accessibilityDescription: "Unavailable")
        }
        guard let maskBitmap = mask.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            return nil
        }
        let aspect = CGFloat(maskBitmap.width) / CGFloat(maskBitmap.height)
        let image = NSImage(size: size, flipped: false) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            context.saveGState()
            draw(base: base, holding: holding && base != .offline, increasedContrast: increasedContrast,
                mask: maskBitmap, aspect: aspect, in: rect, context: context)
            context.restoreGState()
            return true
        }
        image.isTemplate = true
        return image
    }

    /// Rounds to the half point, a whole pixel at 2x, so the "r"'s outer edges land on pixel
    /// boundaries.
    private static func snapped(_ value: CGFloat) -> CGFloat {
        (value * 2).rounded() / 2
    }

    /// Draws one state into `rect`. The knockout (`.destinationOut`) clears what is already
    /// there, so this assumes a transparent destination, which a drawing-handler image always
    /// gets.
    private static func draw(
        base: RemiMenuBarStatus.Base,
        holding: Bool,
        increasedContrast: Bool,
        mask: CGImage,
        aspect: CGFloat,
        in rect: CGRect,
        context: CGContext
    ) {
        context.interpolationQuality = .high
        context.setFillColor(CGColor(gray: 0, alpha: 1))
        context.setStrokeColor(CGColor(gray: 0, alpha: 1))

        let square = rect.insetBy(dx: squareInset, dy: squareInset)
        let glyphHeight = snapped(square.height * glyphHeightFraction)
        let glyphWidth = snapped(glyphHeight * aspect)
        let glyph = CGRect(
            x: snapped(square.midX - glyphWidth / 2),
            y: snapped(square.midY - glyphHeight / 2),
            width: glyphWidth,
            height: glyphHeight
        )

        if base == .needsYou {
            // The fill's outer edge is the outline's outer edge, so both states occupy the same
            // footprint.
            context.addPath(CGPath(roundedRect: square, cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil))
            context.fillPath()
            context.setBlendMode(.destinationOut)
            context.draw(mask, in: glyph)
        } else {
            context.setLineWidth(borderWidth)
            if base == .offline { context.setLineDash(phase: 1, lengths: [2, 2]) }
            let stroked = square.insetBy(dx: borderWidth / 2, dy: borderWidth / 2)
            context.addPath(CGPath(
                roundedRect: stroked,
                cornerWidth: cornerRadius - borderWidth / 2,
                cornerHeight: cornerRadius - borderWidth / 2,
                transform: nil
            ))
            context.strokePath()
            if base == .offline && !increasedContrast { context.setAlpha(0.55) }
            context.draw(mask, in: glyph)
        }

        if holding {
            let dot = CGRect(x: rect.maxX - 5, y: rect.minY + 0.5, width: 4.5, height: 4.5)
            context.setBlendMode(.clear)
            context.fillEllipse(in: dot.insetBy(dx: -1, dy: -1))
            context.setBlendMode(.normal)
            context.fillEllipse(in: dot)
        }
    }
}
#endif

#if DEBUG && canImport(AppKit)
import SwiftUI

extension RemiMenuBarIcon {
    /// The mask from the Mac asset catalog in the source tree, for the preview.
    static func previewMask() -> NSImage? {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Mac/Assets.xcassets/MenuBarGlyph.imageset/r-mask.png")
        return NSImage(contentsOf: url)
    }
}

/// Standard and increased contrast on light and dark backgrounds at menu-bar size.
struct MenuBarIconGallery: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ForEach(["Light", "Dark"], id: \.self) { appearance in
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 24) {
                        ForEach(RemiMenuBarStatus.Base.allCases, id: \.self) { base in
                            VStack(spacing: 10) {
                                icon(base: base, holding: false, contrast: false)
                                icon(base: base, holding: true, contrast: true)
                            }
                        }
                    }
                }
                .padding(14)
                .background(appearance == "Light" ? Color(white: 0.92) : Color(white: 0.16))
                .environment(\.colorScheme, appearance == "Light" ? .light : .dark)
            }
        }
        .padding()
    }

    @ViewBuilder
    private func icon(base: RemiMenuBarStatus.Base, holding: Bool, contrast: Bool) -> some View {
        if let mask = RemiMenuBarIcon.previewMask(),
           let image = RemiMenuBarIcon.image(base: base, mask: mask, holding: holding, increasedContrast: contrast) {
            Image(nsImage: image)
                .renderingMode(.template)
                .interpolation(.none)
                .resizable()
                .frame(width: RemiMenuBarIcon.size.width, height: RemiMenuBarIcon.size.height)
                .foregroundStyle(.primary)
        } else {
            Text("no mask")
        }
    }
}

#Preview("Menu bar icon") { MenuBarIconGallery() }
#endif
