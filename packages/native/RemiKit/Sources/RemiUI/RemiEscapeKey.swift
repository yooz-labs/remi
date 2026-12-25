#if os(macOS)
import AppKit
import SwiftUI

public extension View {
    /// Escape goes from Terminal back to Chat. Whoever has a use for the key comes first: a sheet, a
    /// popover or a menu has a window of its own, an input method keeps it while it composes in the message
    /// box, and `isOn` is false while a question waits, for which Escape is no answer.
    func remiEscapeReturnsToChat(_ isOn: Bool, action: @escaping () -> Void) -> some View {
        background(RemiEscapeKey(isOn: isOn, action: action).frame(width: 0, height: 0).accessibilityHidden(true))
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

        private func takes(_ event: NSEvent) -> Bool {
            guard let action, event.keyCode == 53, let window, event.window === window, window.attachedSheet == nil,
                  event.modifierFlags.isDisjoint(with: [.command, .option, .control, .shift]),
                  (window.firstResponder as? NSTextInputClient)?.hasMarkedText() != true else { return false }
            action()
            return true
        }
    }
}
#endif
