#if os(macOS)
import AppKit
import SwiftUI
import Testing

/// A SwiftUI view in a window that is never on a screen, read and pressed through its accessibility
/// elements, as an assistive app would. So a test sees what the production view shows, not a copy of
/// the rule behind it.
@MainActor final class RenderedView {
    struct Element {
        let role: String
        /// The label of a control, or the text of a line.
        let text: String
        /// What a toggle says of its state.
        let value: String
        /// The accessibility hint, if any.
        let hint: String
        let frame: CGRect
        let isEnabled: Bool
        let isFocused: Bool
        let isSelected: Bool
        fileprivate let node: NSObject

        @MainActor func press() { _ = node.perform(NSSelectorFromString("accessibilityPerformPress")) }
    }

    let size: CGSize
    private let host: NSView
    private let window: NSWindow

    init(_ view: some View, size: CGSize, scheme: ColorScheme = .light, contrast: ColorSchemeContrast = .standard) {
        self.size = size
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        // SwiftUI builds its elements only once somebody asks for them.
        NSApp.perform(NSSelectorFromString("accessibilitySetValue:forAttribute:"), with: true, with: "AXEnhancedUserInterface")
        host = NSHostingView(rootView: view.frame(width: size.width, height: size.height)
            .background(scheme == .dark ? Color.black : Color.white).environment(\.colorScheme, scheme)
            .environment(\._colorSchemeContrast, contrast))
        host.frame = CGRect(origin: .zero, size: size)
        window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.setFrameOrigin(CGPoint(x: -12000, y: -12000))
        let name: NSAppearance.Name = switch (scheme == .dark, contrast == .increased) {
        case (false, false): .aqua
        case (true, false): .darkAqua
        case (false, true): .accessibilityHighContrastAqua
        case (true, true): .accessibilityHighContrastDarkAqua
        }
        window.appearance = NSAppearance(named: name)
        window.contentView = host
    }

    func close() {
        #expect(!window.isVisible)
        window.contentView = nil
    }

    func settle() async throws {
        host.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(120))
        host.layoutSubtreeIfNeeded()
    }

    private static func value(_ node: NSObject, _ name: String) -> Any? {
        node.responds(to: NSSelectorFromString(name)) ? node.value(forKey: name) : nil
    }

    var elements: [Element] {
        func collect(_ node: NSObject) -> [Element] {
            let label = Self.value(node, "accessibilityLabel") as? String ?? ""
            let title = Self.value(node, "accessibilityTitle") as? String ?? ""
            let own = Element(
                role: Self.value(node, "accessibilityRole") as? String ?? "",
                text: !label.isEmpty ? label : !title.isEmpty ? title : Self.value(node, "accessibilityValue") as? String ?? "",
                value: Self.value(node, "accessibilityValue").map { "\($0)" }
                    ?? Self.value(node, "accessibilityValueDescription") as? String ?? "",
                hint: Self.value(node, "accessibilityHelp") as? String ?? "",
                frame: Self.value(node, "accessibilityFrame") as? CGRect ?? .zero,
                isEnabled: Self.value(node, "isAccessibilityEnabled") as? Bool ?? true,
                isFocused: Self.value(node, "isAccessibilityFocused") as? Bool ?? false,
                isSelected: Self.value(node, "isAccessibilitySelected") as? Bool ?? false, node: node)
            let children = Self.value(node, "accessibilityChildren") as? [Any] ?? []
            return [own] + children.compactMap { $0 as? NSObject }.flatMap(collect)
        }
        return collect(host)
    }

    func shows(_ text: String) -> Bool { elements.contains { $0.text.contains(text) } }

    func element(_ text: String, role: NSAccessibility.Role = .button) -> Element? {
        elements.first { $0.text == text && $0.role == role.rawValue }
    }

    /// Presses a control. A missing or disabled one fails the test.
    func press(_ label: String) async throws {
        try await settle()
        try pressNow(label)
        try await settle()
    }

    /// The Escape key, on its way through the app as a person's would be.
    func pressEscape(modifiers: NSEvent.ModifierFlags = [], inAnotherWindow: Bool = false) throws {
        NSApp.sendEvent(try #require(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0, windowNumber: inAnotherWindow ? 0 : window.windowNumber,
            context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53)))
    }

    /// Delivers a key directly to this hidden window and its focused view.
    func pressKey(_ characters: String, code: UInt16) throws {
        window.sendEvent(try #require(NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
            context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)))
    }

    /// Gives the field with this prompt the focus, as a click into it does.
    func focus(prompt: String) throws {
        func find(_ view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable, field.placeholderString == prompt { return field }
            return view.subviews.lazy.compactMap(find).first
        }
        #expect(window.makeFirstResponder(try #require(find(host), "No field \(prompt)")))
        #expect(window.firstResponder is NSTextView)
    }

    /// Focuses the editable text field whose placeholder or accessibility label matches `prompt`,
    /// replaces its text through the AppKit field editor, and commits the edit into SwiftUI.
    func type(intoPrompt prompt: String, text: String) throws {
        func find(_ view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable,
               field.placeholderString == prompt || field.accessibilityLabel() == prompt {
                return field
            }
            return view.subviews.lazy.compactMap(find).first
        }
        let field = try #require(find(host), "No editable field matching \(prompt)")
        #expect(window.makeFirstResponder(field))
        let editor = try #require(window.firstResponder as? NSTextView)
        editor.insertText(text, replacementRange: NSRange(location: 0, length: editor.string.utf16.count))
    }

    /// The focus goes to something at the top of the window that takes no text, as after a click on a
    /// session in the sidebar.
    func focusList() {
        final class List: NSView { override var acceptsFirstResponder: Bool { true } }
        let list = List(frame: NSRect(x: 0, y: host.isFlipped ? 0 : host.bounds.maxY - 20, width: 80, height: 20))
        list.clipsToBounds = true  // else it counts as visible all over the window
        host.addSubview(list)
        #expect(window.makeFirstResponder(list))
        #expect(window.firstResponder === list, "\(String(describing: window.firstResponder))")
    }

    /// Puts text into the message box that an input method has not committed yet.
    func composeText(_ text: String) throws -> NSTextView {
        func find(_ view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable { return field }
            return view.subviews.lazy.compactMap(find).first
        }
        func findText(_ view: NSView) -> NSTextView? { view as? NSTextView ?? view.subviews.lazy.compactMap(findText).first }
        let target: NSView = try #require(find(host) ?? findText(host))
        #expect(window.makeFirstResponder(target))
        let editor = try #require(window.firstResponder as? NSTextView)
        editor.setMarkedText(text, selectedRange: NSRange(location: 0, length: 1), replacementRange: NSRange(location: NSNotFound, length: 0))
        #expect(editor.hasMarkedText())
        return editor
    }

    private var scrollView: NSScrollView? {
        func find(_ view: NSView) -> NSScrollView? {
            if let scroll = view as? NSScrollView, scroll.documentView != nil { return scroll }
            return view.subviews.lazy.compactMap(find).first
        }
        return find(host)
    }

    func scrollDistances() throws -> (fromTop: CGFloat, fromBottom: CGFloat) {
        let scroll = try #require(scrollView)
        let document = try #require(scroll.documentView)
        let visible = scroll.documentVisibleRect
        let top = visible.minY - document.bounds.minY
        let bottom = document.bounds.maxY - visible.maxY
        return document.isFlipped ? (top, bottom) : (bottom, top)
    }

    /// Scrolls the offscreen view's actual clip view without sending a system input event.
    func scrollToTop() throws {
        let scroll = try #require(scrollView)
        let document = try #require(scroll.documentView)
        let top = document.isFlipped ? document.frame.minY : document.frame.maxY - scroll.contentSize.height
        scroll.contentView.scroll(to: CGPoint(x: scroll.contentView.bounds.minX, y: top))
        scroll.reflectScrolledClipView(scroll.contentView)
    }

    /// Chooses a part of the one segmented control, as a click on it does. An accessibility press on such
    /// a part leaves the main run loop stopped, which ends the whole test process with success.
    func choose(segment: Int) async throws {
        func find(_ view: NSView) -> NSSegmentedControl? {
            view as? NSSegmentedControl ?? view.subviews.lazy.compactMap(find).first
        }
        try await settle()
        let control = try #require(find(host))
        control.selectedSegment = segment
        #expect(control.sendAction(control.action, to: control.target))
        try await settle()
    }

    /// The same without a pause, so that nothing else runs between two taps.
    func pressNow(_ label: String) throws {
        let button = try #require(element(label), "No \(label) in \(elements.map(\.text).filter { !$0.isEmpty })")
        try #require(button.isEnabled, "\(label) is off")
        button.press()
    }

    /// A place in the view, from its top left, as the frame that an element there would have.
    func onScreen(_ rect: CGRect) -> CGRect {
        window.convertToScreen(CGRect(x: rect.minX, y: size.height - rect.maxY, width: rect.width, height: rect.height))
    }

    /// The picture, for a person and for the pixel checks.
    func bitmap() throws -> NSBitmapImageRep {
        let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        return bitmap
    }

    /// The contrast between the lightest and the darkest point of `frame`, which for a word on a plain
    /// fill is the contrast of the word. Inset, so that the edge and what is behind it do not count.
    /// The picture is in the color space of the display, and a color read from it does not say so, so
    /// the whole picture is converted first.
    func contrast(_ picture: NSBitmapImageRep, in frame: CGRect, inset: CGFloat = 6) throws -> Double {
        let bitmap = try #require(picture.converting(to: .sRGB, renderingIntent: .default))
        let scale = CGFloat(bitmap.pixelsWide) / size.width
        let local = window.convertFromScreen(frame).insetBy(dx: inset, dy: inset)
        let columns = Int(max(0, local.minX) * scale)..<max(Int(max(0, local.minX) * scale), Int(min(size.width, local.maxX) * scale))
        let top = Int(max(0, size.height - local.maxY) * scale), bottom = Int(min(size.height, size.height - local.minY) * scale)
        var lightest = 0.0, darkest = 1.0
        for y in top..<max(top, bottom) {
            for x in columns {
                guard let color = bitmap.colorAt(x: x, y: y) else { continue }
                let luminance = Contrast.luminance(color.redComponent, color.greenComponent, color.blueComponent)
                lightest = max(lightest, luminance)
                darkest = min(darkest, luminance)
            }
        }
        return lightest < darkest ? 1 : (lightest + 0.05) / (darkest + 0.05)
    }

    /// How many of the sampled points of `frame` (an element's, in screen coordinates) are dark.
    func darkSamples(_ bitmap: NSBitmapImageRep, in frame: CGRect) -> Int {
        let scale = CGFloat(bitmap.pixelsWide) / size.width
        let local = window.convertFromScreen(frame)
        let left = Int(max(0, local.minX) * scale), right = Int(min(size.width, local.maxX) * scale)
        let top = Int(max(0, size.height - local.maxY) * scale), bottom = Int(min(size.height, size.height - local.minY) * scale)
        var count = 0
        for y in stride(from: top, to: bottom, by: 2) {
            for x in stride(from: left, to: right, by: 2) {
                guard let color = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB), color.alphaComponent > 0.5 else { continue }
                if min(color.redComponent, color.greenComponent, color.blueComponent) < 0.7 { count += 1 }
            }
        }
        return count
    }
}
#endif
