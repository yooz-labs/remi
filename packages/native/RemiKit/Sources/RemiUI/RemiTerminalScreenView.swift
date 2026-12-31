import RemiKit
import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// A picture of a terminal screen (ADR 0046/0047, #1639; defaults to read-only, with opt-in
/// interactive input wired through `RemiTerminalPaneView` and no resize).
///
/// - The text is 13 points, and down to 11 when that makes every column fit. Beyond that the screen
///   scrolls sideways; a row is never wrapped. Blank rows at the end are left out.
/// - Text is escaped for display. Use "Copy screen" to copy the whole live screen as text,
///   including styled rows drawn as cells.
/// - Styled rows use host cell positions. The cursor is a filled block.
/// - VoiceOver has one element for it, with its last line; its "Read the screen" action says all lines.
/// - It draws exactly the screen it is given. `RemiTerminalPaneView` decides when, and hides it.
public struct RemiTerminalScreenView: View {
    let presentation: RemiTerminalScreenPresentation
    let history: TerminalHistoryDisplay?
    let historyIntent: (Bool) -> Void
    let inputActive: Bool
    let onTapToFocus: (() -> Void)?

    private enum ScrollTarget: Hashable {
        case history(Int)
        case screen(Int)
        case live
    }

    @ScaledMetric(relativeTo: .body) private var preferredSize: CGFloat = 13
    @ScaledMetric(relativeTo: .body) private var minimumSize: CGFloat = 11
    @State private var width: CGFloat = 0

    public init(snapshot: SessionTerminalSnapshot, history: TerminalHistoryDisplay? = nil,
                historyIntent: @escaping (Bool) -> Void = { _ in },
                inputActive: Bool = false,
                onTapToFocus: (() -> Void)? = nil) {
        presentation = RemiTerminalScreenPresentation(snapshot)
        self.history = history
        self.historyIntent = historyIntent
        self.inputActive = inputActive
        self.onTapToFocus = onTapToFocus
    }

    /// The largest size at which `columns` fit in `width`, within the two bounds.
    static func fontSize(width: CGFloat, columns: Int, preferred: CGFloat, minimum: CGFloat) -> CGFloat {
        guard width > 0, columns > 0 else { return preferred }
        let fitting = ((width - margin * 2) / (CGFloat(columns) * columnRatio) * 4).rounded(.down) / 4
        return min(preferred, max(minimum, fitting))
    }

    static let margin = RemiTheme.Spacing.m
    /// The width of one column of the system's monospaced font at one point.
    static let columnRatio: CGFloat = {
        #if canImport(UIKit)
        let font = UIFont.monospacedSystemFont(ofSize: 100, weight: .regular)
        #elseif canImport(AppKit)
        let font = NSFont.monospacedSystemFont(ofSize: 100, weight: .regular)
        #endif
        return ("0" as NSString).size(withAttributes: [.font: font]).width / 100
    }()

    /// Whether the terminal grid should be blanked to avoid app-switcher, screen-lock,
    /// window-minimization, or background window capture on both iOS/iPadOS and macOS (#1641).
    static func shouldConcealDisplay(
        scenePhase: ScenePhase,
        resignedActive: Bool,
        hiddenOrBackgrounded: Bool = false,
        windowMiniaturized: Bool = false,
        runningForPreviews: Bool = ProcessInfo.processInfo.environment["XCODE_RUNNING_FOR_PREVIEWS"] == "1"
    ) -> Bool {
        if resignedActive || hiddenOrBackgrounded || windowMiniaturized { return true }
        if runningForPreviews { return false }
        return scenePhase != .active
    }

    /// Legacy T1 UIKit-only helper retained for `DirectTerminalPaneSourceTests`; `isConcealed`
    /// uses `shouldConcealDisplay` on both UIKit and AppKit (#1641).
    static func shouldConcealSnapshot(
        scenePhase: ScenePhase,
        resignedActive: Bool,
        runningForPreviews: Bool = ProcessInfo.processInfo.environment["XCODE_RUNNING_FOR_PREVIEWS"] == "1"
    ) -> Bool {
        #if canImport(UIKit)
        return shouldConcealDisplay(
            scenePhase: scenePhase,
            resignedActive: resignedActive,
            runningForPreviews: runningForPreviews
        )
        #else
        return false
        #endif
    }

    private var fontSize: CGFloat {
        Self.fontSize(width: width, columns: presentation.columns, preferred: preferredSize, minimum: minimumSize)
    }
    private var cellWidth: CGFloat { fontSize * Self.columnRatio }
    private var rowHeight: CGFloat { (fontSize * 1.35).rounded(.up) }
    private var font: Font { .system(size: fontSize, design: .monospaced) }

    public var body: some View {
        ScrollViewReader { scroll in
            VStack(alignment: .leading, spacing: 0) {
                if history?.rows.isEmpty == false {
                    Button("Back to live") {
                        scroll.scrollTo(ScrollTarget.live, anchor: .bottomLeading)
                        historyIntent(false)
                    }
                    .buttonStyle(.borderless)
                    .padding(.horizontal, Self.margin)
                }
                ScrollView([.horizontal, .vertical]) {
                    // History is capped at 120 rows. Lay them out before scrolling to an anchor
                    // so a lazy estimate for newly inserted rows cannot move the viewport.
                    VStack(alignment: .leading, spacing: 0) {
                        historyControls
                        ForEach(history?.rows ?? []) { row in
                            styledRow(row.picture.cells, cursor: nil)
                                .id(ScrollTarget.history(row.id))
                        }
                        liveScreen.id(ScrollTarget.screen(0))
                        Color.clear.frame(height: 1).id(ScrollTarget.live).accessibilityHidden(true)
                    }
                    .frame(minWidth: cellWidth * CGFloat(presentation.columns), alignment: .leading)
                    .padding(.horizontal, Self.margin)
                    .padding(.bottom, RemiTheme.Spacing.xs)
                    .textSelection(.enabled)
                }
                .scrollBounceBehavior(.basedOnSize, axes: [.horizontal, .vertical])
                .defaultScrollAnchor(.topLeading, for: .alignment)
                .defaultScrollAnchor(.bottomLeading, for: .initialOffset)
                .defaultScrollAnchor(history?.rows.isEmpty != false ? .bottomLeading : nil, for: .sizeChanges)
                .onScrollGeometryChange(for: Bool.self) { geometry in
                    geometry.contentSize.height > geometry.containerSize.height
                        && geometry.contentOffset.y <= -geometry.contentInsets.top + 1
                } action: { _, atTop in
                    if atTop && history?.canReadEarlier == true && history?.loading == false {
                        historyIntent(true)
                    }
                }
                .onChange(of: history?.rows.first?.id) { previous, first in
                    if first != nil {
                        scroll.scrollTo(previous.map(ScrollTarget.history) ?? .screen(0), anchor: .topLeading)
                    }
                }
                .onChange(of: history?.generation) { _, _ in
                    scroll.scrollTo(ScrollTarget.live, anchor: .bottomLeading)
                }
                .onChange(of: history?.viewId) { _, _ in
                    scroll.scrollTo(ScrollTarget.live, anchor: .bottomLeading)
                }
                .simultaneousGesture(
                    TapGesture().onEnded {
                        if inputActive { onTapToFocus?() }
                    }
                )
            }
        }
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
    }

    @ViewBuilder
    private var historyControls: some View {
        if let history {
            if history.loading {
                ProgressView().controlSize(.small).accessibilityLabel("Loading earlier lines")
            } else if history.canReadEarlier {
                Button("Earlier lines") { historyIntent(true) }.buttonStyle(.borderless)
            }
            if history.expired {
                Text("Earlier lines are no longer available").foregroundStyle(.secondary)
            }
        }
    }

    private var liveScreen: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(presentation.shownRows) { row in
                rowView(row).frame(height: rowHeight, alignment: .leading)
            }
        }
        .contextMenu {
            Button("Copy screen", systemImage: "doc.on.doc") { RemiClipboard.copy(presentation.plainText) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(inputActive ? "Terminal, interactive input enabled" : presentation.accessibilityLabel)
        .accessibilityValue(presentation.lastLine)
        .accessibilityAction(named: "Read the screen") {
            AccessibilityNotification.Announcement(presentation.spokenText).post()
        }
        .accessibilityAction(named: "Copy screen") { RemiClipboard.copy(presentation.plainText) }
    }

    @ViewBuilder
    private func rowView(_ row: RemiTerminalScreenPresentation.Row) -> some View {
        if let styled = row.styledCells {
            styledRow(styled, cursor: row.cursorColumn)
        } else if row.isUniformWidth && row.cursorColumn == nil {
            Text(row.text.isEmpty ? " " : row.text)
                .font(font)
                .lineLimit(1)
                .fixedSize()
        } else {
            let cursorIndex = presentation.cursorCellIndex(in: row)
            HStack(spacing: 0) {
                ForEach(Array(row.cells.enumerated()), id: \.offset) { index, cell in
                    cellView(cell, isCursor: index == cursorIndex)
                }
                if row.cursorColumn != nil, cursorIndex == nil {
                    // The cursor can sit past the last character of a row.
                    cursorBlock(cell: nil)
                        .padding(.leading, cellWidth * CGFloat(max(0, (row.cursorColumn ?? 0) - row.usedColumns)))
                }
            }
        }
    }

    /// Draw the cell's full background and clip to exactly the columns it owns.
    private func styledRow(_ cells: [TerminalPictureCell], cursor: Int?) -> some View {
        Canvas { context, _ in
            var column = 0
            for cell in cells {
                let end = column + cell.width
                let isCursor = cursor.map { (column..<end).contains($0) } ?? false
                let rect = CGRect(x: CGFloat(column) * cellWidth, y: 0,
                                  width: CGFloat(cell.width) * cellWidth, height: rowHeight)
                let fg = Self.color(cell.foreground) ?? .primary
                let bg = Self.color(cell.background) ?? defaultBackground
                if cell.background != 0 || cell.inverse || isCursor {
                    context.fill(Path(rect), with: .color(isCursor ? .primary : cell.inverse ? fg : bg))
                }
                if cell.text != " " {
                    var glyph = context
                    glyph.clip(to: Path(rect))
                    let color = isCursor ? defaultBackground : cell.inverse ? bg : fg
                    glyph.draw(Text(verbatim: RemiDisplayText.escape(cell.text)).font(font).foregroundColor(color),
                               at: CGPoint(x: rect.minX, y: rect.midY), anchor: .leading)
                }
                column = end
            }
        }
        .frame(width: cellWidth * CGFloat(presentation.columns), height: rowHeight)
        .accessibilityLabel(Self.styledRowLabel(cells))
    }

    static func styledRowLabel(_ cells: [TerminalPictureCell]) -> String {
        var text = cells.map(\.text).joined()
        while text.last == " " { text.removeLast() }
        return RemiDisplayText.escape(text)
    }

    private var defaultBackground: Color {
        #if canImport(UIKit)
        Color(uiColor: .systemBackground)
        #elseif canImport(AppKit)
        Color(nsColor: .textBackgroundColor)
        #endif
    }

    private static let ansiColors: [Int] = [
        0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5,
        0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff, 0xff00ff, 0x00ffff, 0xffffff,
    ]

    private static func color(_ encoded: Int) -> Color? {
        guard encoded > 0 else { return nil }
        let index = encoded - 1
        let rgb: Int
        switch index {
        case 0..<16:
            rgb = ansiColors[index]
        case 16..<232:
            let cube = [0, 95, 135, 175, 215, 255]
            let color = index - 16
            rgb = cube[color / 36] << 16 | cube[(color / 6) % 6] << 8 | cube[color % 6]
        case 232..<256:
            rgb = (8 + 10 * (index - 232)) * 0x010101
        default:
            rgb = index - 256
        }
        return Color(red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
                     blue: Double(rgb & 255) / 255)
    }

    private func cellView(_ cell: RemiTerminalCell, isCursor: Bool) -> some View {
        Group {
            if isCursor {
                cursorBlock(cell: cell)
            } else {
                Text(cell.text).font(font).lineLimit(1).fixedSize()
            }
        }
        .frame(width: cellWidth * CGFloat(cell.width), alignment: .leading)
    }

    /// An inverted block: the cell's own text on a primary-colored fill.
    private func cursorBlock(cell: RemiTerminalCell?) -> some View {
        Text(cell?.text ?? " ")
            .font(font)
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(.background)
            .background(.primary)
            .frame(width: cellWidth * CGFloat(cell?.width ?? 1), alignment: .leading)
    }
}

#if canImport(AppKit)
/// Observes the containing `NSWindow` for minimization so the terminal grid blanks
/// synchronously in `willMiniaturizeNotification` before Dock thumbnail capture (#1641).
struct RemiMacWindowMiniaturizeObserver: NSViewRepresentable {
    let onMiniaturizeChange: @MainActor (Bool) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onMiniaturizeChange: onMiniaturizeChange)
    }

    func makeNSView(context: Context) -> ObservingNSView {
        let view = ObservingNSView()
        let coordinator = context.coordinator
        view.onWindowChange = { window in
            coordinator.attach(to: window)
        }
        return view
    }

    func updateNSView(_ nsView: ObservingNSView, context: Context) {
        context.coordinator.onMiniaturizeChange = onMiniaturizeChange
        context.coordinator.attach(to: nsView.window)
    }

    static func dismantleNSView(_ nsView: ObservingNSView, coordinator: Coordinator) {
        coordinator.detach()
    }

    final class ObservingNSView: NSView {
        var onWindowChange: (@MainActor (NSWindow?) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onWindowChange?(window)
        }
    }

    @MainActor
    final class Coordinator {
        var onMiniaturizeChange: @MainActor (Bool) -> Void
        private weak var observedWindow: NSWindow?
        nonisolated(unsafe) private var willMiniaturizeObserver: NSObjectProtocol?
        nonisolated(unsafe) private var didDeminiaturizeObserver: NSObjectProtocol?

        init(onMiniaturizeChange: @escaping @MainActor (Bool) -> Void) {
            self.onMiniaturizeChange = onMiniaturizeChange
        }

        func attach(to window: NSWindow?) {
            guard observedWindow !== window else { return }
            detach()
            observedWindow = window
            guard let window else {
                onMiniaturizeChange(false)
                return
            }
            onMiniaturizeChange(window.isMiniaturized)
            let center = NotificationCenter.default
            // Deliver synchronously on the posting (main) thread so concealment applies
            // before AppKit captures the Dock miniaturization thumbnail.
            willMiniaturizeObserver = center.addObserver(
                forName: NSWindow.willMiniaturizeNotification,
                object: window,
                queue: nil
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.onMiniaturizeChange(true)
                }
            }
            didDeminiaturizeObserver = center.addObserver(
                forName: NSWindow.didDeminiaturizeNotification,
                object: window,
                queue: nil
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.onMiniaturizeChange(false)
                }
            }
        }

        func detach() {
            let center = NotificationCenter.default
            if let observer = willMiniaturizeObserver {
                center.removeObserver(observer)
                willMiniaturizeObserver = nil
            }
            if let observer = didDeminiaturizeObserver {
                center.removeObserver(observer)
                didDeminiaturizeObserver = nil
            }
            observedWindow = nil
        }

        deinit {
            let center = NotificationCenter.default
            if let observer = willMiniaturizeObserver {
                center.removeObserver(observer)
            }
            if let observer = didDeminiaturizeObserver {
                center.removeObserver(observer)
            }
        }
    }
}
#endif

#if DEBUG
#Preview("Golden snapshot, wide and combining") {
    RemiTerminalScreenView(snapshot: RemiPreviewData.fixtureTerminalSnapshot)
        .frame(height: 140)
        .padding()
}

#Preview("80 by 24 screen") {
    RemiTerminalScreenView(snapshot: RemiPreviewData.wideTerminalSnapshot)
        .padding()
}

#Preview("80 by 24 at accessibility size") {
    RemiTerminalScreenView(snapshot: RemiPreviewData.wideTerminalSnapshot)
        .environment(\.dynamicTypeSize, .accessibility3)
        .padding()
}
#endif
