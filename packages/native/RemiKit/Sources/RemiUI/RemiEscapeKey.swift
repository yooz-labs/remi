#if os(macOS)
import AppKit
import SwiftUI

public extension View {
    /// Escape goes from Terminal back to Chat, unless the focus is in a text field outside this view (the
    /// terminal and the message box). Whoever has a use for the key comes first: a field elsewhere in the
    /// window, such as the search of the sessions; a sheet, a popover or a menu, which has a window of its own; an input
    /// method that composes in the message box. `isOn` is false while a question waits, for which Escape is
    /// no answer.
    func remiEscapeReturnsToChat(_ isOn: Bool, action: @escaping () -> Void) -> some View {
        background(RemiEscapeKey(isOn: isOn, action: action).accessibilityHidden(true))
    }
}

private struct RemiEscapeKey: NSViewRepresentable {
    let isOn: Bool
    let action: () -> Void

    func makeNSView(context: Context) -> KeyView { KeyView() }
    func updateNSView(_ view: KeyView, context: Context) { view.action = isOn ? action : nil }

    final class KeyView: NSView {
        var action: (() -> Void)?
        private var monitor: Any?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = window == nil ? nil : NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                MainActor.assumeIsolated { self?.takes(event) == true } ? nil : event
            }
        }

        /// It only marks the area behind the view.
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        /// Something else with the focus, such as the list of sessions after a click, has no use for Escape.
        private func isFocusInAnotherField(in window: NSWindow) -> Bool {
            guard let focused = window.firstResponder as? NSView, focused is NSTextInputClient else { return false }
            let shown = focused.convert(focused.visibleRect, to: nil)
            return shown.isEmpty || !convert(bounds, to: nil).contains(NSPoint(x: shown.midX, y: shown.midY))
        }

        private func takes(_ event: NSEvent) -> Bool {
            guard let action, event.keyCode == 53, let window, event.window === window, window.attachedSheet == nil,
                  event.modifierFlags.isDisjoint(with: [.command, .option, .control, .shift]),
                  !isFocusInAnotherField(in: window), (window.firstResponder as? NSTextInputClient)?.hasMarkedText() != true else { return false }
            action()
            return true
        }
    }
}
#endif
