import Foundation
import Testing
@testable import RemiUI

#if canImport(AppKit)
import AppKit
import SwiftUI

@Suite struct MenuBarIconTests {
    /// The mask the Mac app ships, read from its asset catalog in the source tree.
    private func mask() throws -> NSImage {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Mac/Assets.xcassets/MenuBarGlyph.imageset/r-mask.png")
        return try #require(NSImage(contentsOf: url), "the menu bar glyph mask is missing from the Mac asset catalog")
    }

    private func alphas(needsYou: Bool) throws -> [[Double]] {
        try alphas(base: needsYou ? .needsYou : .calm, scale: 2)
    }

    private func alphas(base: RemiMenuBarStatus.Base, scale: Int, hold: Bool = false, contrast: Bool = false) throws -> [[Double]] {
        let mask = try mask()
        let image = try #require(RemiMenuBarIcon.image(base: base, mask: mask, holding: hold, increasedContrast: contrast))
        let side = Int(RemiMenuBarIcon.size.width) * scale
        let rep = try #require(NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0))
        let context = try #require(NSGraphicsContext(bitmapImageRep: rep))
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        image.draw(in: NSRect(x: 0, y: 0, width: side, height: side))
        NSGraphicsContext.restoreGraphicsState()
        return (0..<side).map { y in
            (0..<side).map { x in Double(rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) }
        }
    }

    @Test func theMaskIsBundledAndIsTheLettersShape() throws {
        let mask = try mask()
        let bitmap = try #require(mask.cgImage(forProposedRect: nil, context: nil, hints: nil))
        #expect(bitmap.width > 100 && bitmap.height > 100)
        // Cropped to the glyph, so it is not a wide or tall strip.
        let aspect = Double(bitmap.width) / Double(bitmap.height)
        #expect(aspect > 0.7 && aspect < 1.4)
    }

    @Test func bothStatesAreMonochromeTemplatesOnTheStandardCanvas() throws {
        let mask = try mask()
        for needsYou in [false, true] {
            let image = try #require(RemiMenuBarIcon.image(needsYou: needsYou, mask: mask))
            #expect(image.isTemplate)
            #expect(image.size == RemiMenuBarIcon.size)
        }
    }

    @Test func theStatesAreInversesInsideTheSameBorder() throws {
        let idle = try alphas(needsYou: false)
        let filled = try alphas(needsYou: true)
        var border = 0, letter = 0, interior = 0, outside = 0
        var letterRows = Set<Int>(), letterColumns = Set<Int>()
        for y in idle.indices {
            for x in idle[y].indices {
                let (a, b) = (idle[y][x], filled[y][x])
                if a > 0.9 && b > 0.9 { border += 1 }
                else if a > 0.9 && b < 0.1 { letter += 1; letterRows.insert(y); letterColumns.insert(x) }
                else if a < 0.1 && b > 0.9 { interior += 1 }
                else if a < 0.1 && b < 0.1 { outside += 1 }
            }
        }
        // A shared outline; the letter filled when idle and knocked out when waiting; the rest of
        // the square the other way round; and the margin around the square empty in both.
        #expect(border > 40)
        #expect(letter > 40)
        #expect(interior > letter)
        #expect(outside > 0)
        // The letter sits in the middle of the canvas, clear of the border.
        let top = letterRows.min() ?? 0, bottom = letterRows.max() ?? 99
        let left = letterColumns.min() ?? 0, right = letterColumns.max() ?? 99
        #expect(top >= 6 && bottom <= 29 && left >= 6 && right <= 29)
        // The mark is square, so its box is about square, and it sits in the middle of the canvas.
        #expect(abs((bottom - top) - (right - left)) <= 3)
        #expect(abs(Double(top + bottom) / 2 - 17.5) <= 1.5)
        #expect(abs(Double(left + right) / 2 - 17.5) <= 1.5)
        // And it is a good part of the square, not a speck, but with room round it: a little over a
        // half of the 16 pt square, which is 18 pixels at 2x.
        #expect(bottom - top + 1 >= 17 && bottom - top + 1 <= 19)
    }

    @Test(arguments: [1, 2])
    func disconnectedHasGapsAndIncreaseContrastStrengthensTheGlyph(scale: Int) throws {
        let calm = try alphas(base: .calm, scale: scale)
        let normal = try alphas(base: .offline, scale: scale)
        let contrast = try alphas(base: .offline, scale: scale, contrast: true)
        let edge = normal[scale]
        #expect(edge[(4 * scale)..<(14 * scale)].contains { $0 < 0.1 })
        #expect(edge[(4 * scale)..<(14 * scale)].contains { $0 > 0.7 })
        #expect(edge == contrast[scale])
        let middle = (5 * scale)..<(13 * scale)
        let standardGlyph = middle.flatMap { y in middle.map { x in normal[y][x] } }
        let contrastGlyph = middle.flatMap { y in middle.map { x in contrast[y][x] } }
        #expect((standardGlyph.max() ?? 0) < 0.61)
        #expect((contrastGlyph.max() ?? 0) > 0.9)
        #expect(calm != normal)
    }

    @Test(arguments: [1, 2], [false, true])
    func holdDotHasAHaloAndOnlyAppearsOnConnectedStates(scale: Int, contrast: Bool) throws {
        for base in [RemiMenuBarStatus.Base.calm, .needsYou, .offline, .unavailable] {
            let ordinary = try alphas(base: base, scale: scale, contrast: contrast)
            let hold = try alphas(base: base, scale: scale, hold: true, contrast: contrast)
            if base == .calm || base == .needsYou {
                #expect(ordinary != hold)
                let nearDot = hold[(15 * scale)..<(17 * scale)].flatMap { $0[(14 * scale)..<(17 * scale)] }
                #expect(nearDot.contains { $0 > 0.95 })
                #expect(hold[15 * scale][11 * scale] == ordinary[15 * scale][11 * scale])
                // The 1 pt halo ring around the dot is cut out of whatever was drawn there, so the
                // dot reads apart from the square. Deleting the `.clear` cut fails this: those
                // pixels would stay solid.
                let ring = haloRing(scale: scale).filter { ordinary[$0.y][$0.x] > 0.9 }
                if base == .needsYou { #expect(ring.count >= 2) }
                for pixel in ring {
                    #expect(hold[pixel.y][pixel.x] < 0.1, "halo pixel \(pixel) at \(scale)x is not cleared")
                }
            } else {
                #expect(ordinary == hold)
            }
        }
    }

    /// Pixels (top-left origin, as `alphas` returns them) at least 95% inside the halo ring, between
    /// the dot's 2.25 pt radius and its 3.25 pt cut, measured by sampling each pixel on a 16 by 16
    /// grid. The dot is centered at (15.25, 2.75) pt from the bottom left. At 1x a 1 pt ring holds
    /// only a couple of such pixels; at 2x it holds dozens.
    private func haloRing(scale: Int) -> [(x: Int, y: Int)] {
        let side = Int(RemiMenuBarIcon.size.width) * scale
        let s = Double(scale)
        let center = (x: 15.25, y: Double(RemiMenuBarIcon.size.height) - 2.75)
        let samples = 16
        var pixels: [(x: Int, y: Int)] = []
        for y in 0..<side {
            for x in 0..<side {
                var inRing = 0
                for i in 0..<samples {
                    for j in 0..<samples {
                        let px = (Double(x) + (Double(i) + 0.5) / Double(samples)) / s - center.x
                        let py = (Double(y) + (Double(j) + 0.5) / Double(samples)) / s - center.y
                        let d = (px * px + py * py).squareRoot()
                        if d >= 2.25 && d < 3.25 { inRing += 1 }
                    }
                }
                if Double(inRing) >= 0.95 * Double(samples * samples) { pixels.append((x, y)) }
            }
        }
        return pixels
    }

    #if DEBUG
    @Test(arguments: [1.0, 2.0])
    @MainActor func iconGalleryRendersHeadlessly(scale: Double) throws {
        let renderer = ImageRenderer(content: MenuBarIconGallery())
        renderer.scale = scale
        let image = try #require(renderer.cgImage)
        #expect(image.width > Int(100 * scale))
        if let directory = ProcessInfo.processInfo.environment["REMI_MH2B_PREVIEW_DIR"] {
            let bitmap = NSBitmapImageRep(cgImage: image)
            let png = try #require(bitmap.representation(using: .png, properties: [:]))
            let name = "menu-bar-\(Int(scale))x.png"
            try png.write(to: URL(fileURLWithPath: directory).appendingPathComponent(name))
        }
    }
    #endif

    @Test func theEmptyStateHasAnEmptyMiddleAndTheWaitingStateAFilledOne() throws {
        let idle = try alphas(needsYou: false)
        let filled = try alphas(needsYou: true)
        // Just inside the left border, level with the middle and clear of the letter: empty when idle, solid when waiting.
        #expect(idle[18][5] < 0.1)
        #expect(filled[18][5] > 0.9)
    }
}
#endif
