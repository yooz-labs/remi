import SwiftUI
import Testing
@testable import RemiUI

@MainActor
@Suite struct RemiLayoutModeTests {
    @Test func sizeClassDecides() {
        #expect(RemiLayoutMode.resolve(horizontalSizeClass: .regular, width: 300) == .regular)
        #expect(RemiLayoutMode.resolve(horizontalSizeClass: .compact, width: 1_200) == .compact)
    }

    @Test func widthStandsInOnlyWithoutASizeClass() {
        #expect(RemiLayoutMode.resolve(horizontalSizeClass: nil, width: 699) == .compact)
        #expect(RemiLayoutMode.resolve(horizontalSizeClass: nil, width: 700) == .regular)
        #expect(RemiLayoutMode.resolve(horizontalSizeClass: nil) == .compact)
    }

    /// Lays out `remiReadableColumn()` in a canvas of `canvas` points and returns the
    /// width the content got and where its leading edge landed.
    private func column(in canvas: CGFloat) -> (width: CGFloat, leading: CGFloat) {
        final class Box: @unchecked Sendable { var frame = CGRect.zero }
        let box = Box()
        let view = Color.clear
            .frame(height: 10)
            .background {
                GeometryReader { proxy in
                    box.frame = proxy.frame(in: .named("canvas"))
                    return Color.clear
                }
            }
            .remiReadableColumn()
            .frame(width: canvas, height: 50)
            .coordinateSpace(name: "canvas")
        let renderer = ImageRenderer(content: view)
        _ = renderer.cgImage
        return (box.frame.width, box.frame.minX)
    }

    @Test func narrowCanvasIsUnchanged() {
        let narrow = column(in: 320)
        #expect(narrow.width == 320)
        #expect(narrow.leading == 0)
    }

    @Test func canvasAtTheCapIsUnchanged() {
        #expect(column(in: 720).width == 720)
    }

    @Test func wideCanvasGetsACenteredCappedColumn() {
        let wide = column(in: 1_000)
        #expect(wide.width == 720)
        #expect(wide.leading == 140)
    }

    private func scrollColumn(in canvas: CGFloat, offeredWidth: CGFloat?) -> (width: CGFloat, leading: CGFloat) {
        final class Box: @unchecked Sendable { var frame = CGRect.zero }
        let box = Box()
        let view = ScrollView {
            Color.clear
                .frame(height: 10)
                .background {
                    GeometryReader { proxy in
                        box.frame = proxy.frame(in: .named("scroll-canvas"))
                        return Color.clear
                    }
                }
                .remiReadableScrollColumn()
        }
        .environment(\.remiScrollColumnWidth, offeredWidth)
        .frame(width: canvas, height: 80)
        .coordinateSpace(name: "scroll-canvas")
        let renderer = ImageRenderer(content: view)
        _ = renderer.cgImage
        return (box.frame.width, box.frame.minX)
    }

    @Test func scrollColumnWithExplicitWidthMatchesNarrowAndWidePanes() {
        let narrow = scrollColumn(in: 420, offeredWidth: 420)
        #expect(narrow.width == 420)
        #expect(narrow.leading == 0)

        let wide = scrollColumn(in: 1_050, offeredWidth: 1_050)
        #expect(wide.width == 720)
        #expect(wide.leading == 165)

        let zeroInitial = scrollColumn(in: 1_050, offeredWidth: 0)
        #expect(zeroInitial.width == 720)
        #expect(zeroInitial.leading == 165)
    }

    @Test func scrollColumnWithExplicitWidthCentersAcrossStaticCanvasWidths() {
        let expected: [(CGFloat, CGFloat, CGFloat)] = [
            (1_200, 720, 240),
            (800, 720, 40),
            (500, 500, 0),
        ]
        for (canvas, expectedWidth, expectedLeading) in expected {
            let measured = scrollColumn(in: canvas, offeredWidth: canvas)
            #expect(measured.width == expectedWidth, "canvas \(canvas): got \(measured.width)")
            #expect(measured.leading == expectedLeading, "canvas \(canvas): got \(measured.leading)")
        }
    }

    #if os(macOS)
    @Test func scrollColumnStandaloneNilWidthCentersAtCap() async throws {
        final class Box: @unchecked Sendable { var frame = CGRect.zero }
        let box = Box()
        let content = ScrollView {
            Color.clear
                .frame(height: 10)
                .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .named("standalone-scroll-canvas")) }) {
                    box.frame = $0
                }
                .remiReadableScrollColumn()
        }
        .coordinateSpace(name: "standalone-scroll-canvas")
        let view = RenderedView(content, size: CGSize(width: 1_050, height: 80))
        defer { view.close() }
        try await view.settle()
        #expect(abs(box.frame.width - 720) <= 1, "got \(box.frame)")
        #expect(abs(box.frame.minX - 165) <= 1, "got \(box.frame)")
    }
    #endif

    @Test func scrollColumnShrinksBelowExplicitWidthWhenSideViewerNarrowsScrollView() {
        let narrowed = scrollColumn(in: 560, offeredWidth: 1_050)
        #expect(narrowed.width == 560)
        #expect(narrowed.leading == 0)
    }
}
