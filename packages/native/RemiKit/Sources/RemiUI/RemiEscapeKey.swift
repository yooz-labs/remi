#if os(macOS)
import AppKit
import SwiftUI

public extension View {
    /// Escape goes from Terminal back to Chat, unless the focus is in a text field outside this view (the
    /// terminal and the message box). Whoever has a use for the key comes first: an inline confirmation
    /// in the same window; a field elsewhere in the window, such as the search of the sessions; a sheet,
    /// a popover or a menu, which has a window of its own; an input method that composes in the message
    /// box. `isOn` is false while a question waits, for which Escape is no answer.
    func remiEscapeReturnsToChat(_ isOn: Bool, action: @escaping () -> Void) -> some View {
        background(RemiEscapeKey(isOn: isOn, priority: .returnToChat, action: action).accessibilityHidden(true))
    }

    /// Cancels an inline confirmation when Escape is pressed in this window, ahead of returning from
    /// Terminal to Chat, unless a sheet is attached, an input method is composing marked text, or
    /// focus is in a text field outside the enclosing escape scope (#2008).
    func remiEscapeCancels(_ isOn: Bool, action: @escaping () -> Void) -> some View {
        background(RemiEscapeKey(isOn: isOn, priority: .inlineConfirmation, action: action).accessibilityHidden(true))
    }

    /// Marks the container (such as a session bar or Board tile) whose own message field belongs to
    /// inline confirmations inside it, while fields outside it (such as session search) keep Escape.
    func remiEscapeScope() -> some View {
        background(RemiEscapeScope().accessibilityHidden(true))
    }
}

private enum RemiEscapePriority: Int, Comparable {
    case returnToChat = 0
    case inlineConfirmation = 1

    static func < (lhs: Self, rhs: Self) -> Bool { lhs.rawValue < rhs.rawValue }
}

/// Coordinates all active Escape handlers in the app so higher-priority inline confirmations always
/// run before terminal-to-chat in the same window, regardless of view mount order.
@MainActor
private final class RemiEscapeDispatcher {
    static let shared = RemiEscapeDispatcher()

    private struct Entry { weak var view: RemiEscapeKey.KeyView? }
    private struct ScopeEntry { weak var view: RemiEscapeScope.ScopeView? }

    private var entries: [Entry] = []
    private var scopes: [ScopeEntry] = []
    private var monitor: Any?
    private var activationCounter: UInt64 = 0

    func nextActivationOrder() -> UInt64 {
        activationCounter += 1
        return activationCounter
    }

    func register(_ view: RemiEscapeKey.KeyView) {
        entries.removeAll { $0.view == nil || $0.view === view }
        entries.append(Entry(view: view))
        ensureMonitor()
    }

    func unregister(_ view: RemiEscapeKey.KeyView) {
        entries.removeAll { $0.view == nil || $0.view === view }
        if entries.isEmpty, let monitor {
            NSEvent.removeMonitor(monitor)
            self.monitor = nil
        }
    }

    func registerScope(_ view: RemiEscapeScope.ScopeView) {
        scopes.removeAll { $0.view == nil || $0.view === view }
        scopes.append(ScopeEntry(view: view))
    }

    func unregisterScope(_ view: RemiEscapeScope.ScopeView) {
        scopes.removeAll { $0.view == nil || $0.view === view }
    }

    func enclosingScopeRect(for view: NSView, in window: NSWindow) -> NSRect? {
        scopes.removeAll { $0.view == nil }
        let viewRect = view.convert(view.bounds, to: nil)
        let center = NSPoint(x: viewRect.midX, y: viewRect.midY)
        var best: NSRect?
        for entry in scopes {
            guard let scope = entry.view, scope.window === window,
                  !scope.isHiddenOrHasHiddenAncestor, !scope.bounds.intersection(scope.visibleRect).isEmpty else { continue }
            let rect = scope.convert(scope.bounds, to: nil)
            guard !rect.isEmpty, rect.contains(center) else { continue }
            if let existing = best, existing.width * existing.height <= rect.width * rect.height { continue }
            best = rect
        }
        return best
    }

    private func ensureMonitor() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            MainActor.assumeIsolated { self?.dispatch(event) == true } ? nil : event
        }
    }

    private func dispatch(_ event: NSEvent) -> Bool {
        entries.removeAll { $0.view == nil }
        guard event.keyCode == 53, let window = event.window, window.attachedSheet == nil,
              event.modifierFlags.isDisjoint(with: [.command, .option, .control, .shift]),
              (window.firstResponder as? NSTextInputClient)?.hasMarkedText() != true else { return false }

        let focusedPoint: NSPoint? = (window.firstResponder as? NSView).flatMap { focused in
            let shown = focused.convert(focused.visibleRect, to: nil)
            return shown.isEmpty ? nil : NSPoint(x: shown.midX, y: shown.midY)
        }
        let candidates = entries.compactMap(\.view).filter {
            $0.window === window && $0.action != nil && $0.isVisibleInWindow
        }
        let ordered = candidates.sorted { lhs, rhs in
            if lhs.priority != rhs.priority { return lhs.priority > rhs.priority }
            if let point = focusedPoint {
                let lhsContains = lhs.scopeRect(in: window).contains(point)
                let rhsContains = rhs.scopeRect(in: window).contains(point)
                if lhsContains != rhsContains { return lhsContains }
            }
            return lhs.activatedOrder > rhs.activatedOrder
        }
        for candidate in ordered {
            guard !candidate.isFocusInAnotherField(in: window), let action = candidate.action else { continue }
            action()
            return true
        }
        return false
    }
}

private struct RemiEscapeScope: NSViewRepresentable {
    func makeNSView(context: Context) -> ScopeView { ScopeView() }
    func updateNSView(_ view: ScopeView, context: Context) {}

    final class ScopeView: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window != nil { RemiEscapeDispatcher.shared.registerScope(self) }
            else { RemiEscapeDispatcher.shared.unregisterScope(self) }
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}

private struct RemiEscapeKey: NSViewRepresentable {
    let isOn: Bool
    let priority: RemiEscapePriority
    let action: () -> Void

    func makeNSView(context: Context) -> KeyView { KeyView() }
    func updateNSView(_ view: KeyView, context: Context) {
        let wasOn = view.action != nil
        view.priority = priority
        view.action = isOn ? action : nil
        if isOn && !wasOn {
            view.activatedOrder = RemiEscapeDispatcher.shared.nextActivationOrder()
        }
    }

    final class KeyView: NSView {
        var priority: RemiEscapePriority = .returnToChat
        var action: (() -> Void)?
        var activatedOrder: UInt64 = 0

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window != nil { RemiEscapeDispatcher.shared.register(self) }
            else { RemiEscapeDispatcher.shared.unregister(self) }
        }

        /// It only marks the area behind the view.
        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        var isVisibleInWindow: Bool {
            guard let window, !isHiddenOrHasHiddenAncestor else { return false }
            let clipped = bounds.intersection(visibleRect)
            guard !clipped.isEmpty else { return false }
            var visible = convert(clipped, to: nil)
            var current: NSView? = self
            while let ancestor = current {
                if ancestor.alphaValue <= 0 || ancestor.layer?.isHidden == true || (ancestor.layer?.opacity ?? 1) <= 0 {
                    return false
                }
                if ancestor === window.contentView || ancestor.clipsToBounds
                    || ancestor.layer?.masksToBounds == true
                    || ancestor is NSClipView || ancestor is NSScrollView {
                    visible = visible.intersection(ancestor.convert(ancestor.bounds, to: nil))
                    if visible.isEmpty { return false }
                }
                current = ancestor.superview
            }
            return true
        }

        func scopeRect(in window: NSWindow) -> NSRect {
            if priority == .inlineConfirmation,
               let enclosing = RemiEscapeDispatcher.shared.enclosingScopeRect(for: self, in: window) {
                return enclosing
            }
            return convert(bounds, to: nil)
        }

        /// Something else with the focus, such as the list of sessions after a click, has no use for Escape.
        func isFocusInAnotherField(in window: NSWindow) -> Bool {
            guard let focused = window.firstResponder as? NSView, focused is NSTextInputClient else { return false }
            let shown = focused.convert(focused.visibleRect, to: nil)
            return shown.isEmpty || !scopeRect(in: window).contains(NSPoint(x: shown.midX, y: shown.midY))
        }
    }
}
#endif
