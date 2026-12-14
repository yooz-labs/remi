import RemiKit
import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// A read-only, monochrome view of a terminal screen (ADR 0046, #1639).
///
/// - A monospaced grid of exactly `columns` by `rows`. The grid scrolls sideways (and up and
///   down) when Dynamic Type makes it wider than the space it has; it never wraps a row.
/// - Text is escaped for display. Selection is enabled on the grid, but a row with a wide
///   character or the cursor is drawn cell by cell, so a selection there covers single cells
///   and is not a reliable way to copy; "Copy screen" in the context menu always copies the
///   whole screen as text.
/// - The cursor is a filled block, so it never depends on color. There are no colors and no
///   input: the screen cannot be typed into.
/// - VoiceOver reads a summary of the screen with a "read only" note, then each row as one
///   element; the cursor's row also says its column, so the cursor is reachable.
/// - The view shows exactly the screen it is given. When the view behind it is interrupted or
///   expired, the host keeps the last screen and dims it with a status line (iPhone
///   `TerminalPane`), so stale text is never shown as live; the store clears it when the
///   person leaves, on a refusal, and when the machine is removed.
public struct RemiTerminalScreenView: View {
    let presentation: RemiTerminalScreenPresentation

    @ScaledMetric(relativeTo: .body) private var fontSize: CGFloat = 13
    @Environment(\.scenePhase) private var scenePhase
    @State private var appResignedActive = false
    @State private var appHidden = false
    @State private var windowMiniaturized = false

    public init(snapshot: SessionTerminalSnapshot) {
        presentation = RemiTerminalScreenPresentation(snapshot)
    }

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

    private var isConcealed: Bool {
        Self.shouldConcealDisplay(
            scenePhase: scenePhase,
            resignedActive: appResignedActive,
            hiddenOrBackgrounded: appHidden,
            windowMiniaturized: windowMiniaturized
        )
    }

    private var cellWidth: CGFloat { fontSize * 0.6 }
    private var rowHeight: CGFloat { (fontSize * 1.25).rounded(.up) }
    private var font: Font { .system(size: fontSize, design: .monospaced) }

    public var body: some View {
        Group {
            if isConcealed {
                RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                    .fill(RemiTheme.Color.surface)
                    .overlay {
                        RoundedRectangle(cornerRadius: RemiTheme.Radius.control).stroke(RemiTheme.Color.hairline)
                    }
                    .frame(maxWidth: .infinity, minHeight: 140)
                    .accessibilityLabel("Terminal hidden")
            } else {
                ScrollView([.horizontal, .vertical]) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(presentation.rows) { row in
                            rowView(row)
                                .frame(height: rowHeight, alignment: .leading)
                                .accessibilityElement(children: .ignore)
                                .accessibilityLabel(row.accessibilityLabel)
                        }
                    }
                    .padding(RemiTheme.Spacing.s)
                    .frame(minWidth: cellWidth * CGFloat(presentation.columns) + RemiTheme.Spacing.s * 2, alignment: .leading)
                    .textSelection(.enabled)
                }
                .scrollBounceBehavior(.basedOnSize)
                .background(RemiTheme.Color.surface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
                .overlay {
                    RoundedRectangle(cornerRadius: RemiTheme.Radius.control).stroke(RemiTheme.Color.hairline)
                }
                .contextMenu {
                    Button("Copy screen", systemImage: "doc.on.doc") { copy(presentation.plainText) }
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel(presentation.accessibilitySummary)
            }
        }
        #if canImport(UIKit)
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            appResignedActive = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            appResignedActive = false
        }
        #elseif canImport(AppKit)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willResignActiveNotification)) { _ in
            appResignedActive = true
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            appResignedActive = false
            appHidden = false
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willHideNotification)) { _ in
            appHidden = true
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in
            appHidden = false
        }
        .background(
            RemiMacWindowMiniaturizeObserver { miniaturized in
                windowMiniaturized = miniaturized
            }
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
        )
        #endif
    }

    @ViewBuilder
    private func rowView(_ row: RemiTerminalScreenPresentation.Row) -> some View {
        if row.isUniformWidth && row.cursorColumn == nil {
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

    private func copy(_ text: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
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
