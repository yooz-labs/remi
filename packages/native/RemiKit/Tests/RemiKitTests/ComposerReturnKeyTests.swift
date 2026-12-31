import SwiftUI
import Testing
@testable import RemiUI

@Suite struct ComposerReturnKeyTests {
    private func action(
        _ modifiers: EventModifiers = [],
        canSend: Bool = true,
        isComposing: Bool = false,
        shortcut: RemiComposerSendShortcut = .returnKey
    ) -> RemiComposerReturnKey.Action {
        RemiComposerReturnKey.action(
            modifiers: modifiers,
            canSend: canSend,
            isComposing: isComposing,
            shortcut: shortcut
        )
    }

    @Test func shortcutDefaultsAndResolvesUnknownValues() {
        #expect(RemiComposerSendShortcut.defaultValue == .returnKey)
        #expect(RemiComposerSendShortcut.preferenceKey == "remi.composer.send-shortcut")
        #expect(RemiComposerSendShortcut.resolve(rawValue: "return") == .returnKey)
        #expect(RemiComposerSendShortcut.resolve(rawValue: "command_return") == .commandReturn)
        #expect(RemiComposerSendShortcut.resolve(rawValue: "unknown") == .returnKey)
    }

    @Test func returnSendsAMessage() {
        #expect(action() == .send)
    }

    @Test func shiftReturnAndOptionReturnStartANewLine() {
        #expect(action(.shift) == .passThrough)
        #expect(action(.option) == .passThrough)
        #expect(action([.shift, .command]) == .passThrough)
    }

    @Test func commandAndControlReturnStillSend() {
        #expect(action(.command) == .send)
        #expect(action(.control) == .send)
    }

    @Test func returnWithNothingToSendDoesNothingNotEvenABlankLine() {
        #expect(action(canSend: false) == .ignore)
        #expect(action(.command, canSend: false) == .ignore)
        #expect(action(.control, canSend: false) == .ignore)
    }

    @Test func returnThatConfirmsAnInputMethodsTextIsLeftToTheField() {
        // Japanese, Chinese or Korean text being composed: Return commits it, and must not send.
        #expect(action(isComposing: true) == .passThrough)
        #expect(action(canSend: false, isComposing: true) == .passThrough)
        #expect(action(.command, isComposing: true, shortcut: .commandReturn) == .passThrough)
        #expect(action(.command, canSend: false, isComposing: true, shortcut: .commandReturn) == .passThrough)
    }

    @Test func aNewLineKeyStillBreaksTheLineWhileNothingCanBeSent() {
        // Shift+Return on an empty field is the field's own business (a line break), not ignored.
        #expect(action(.shift, canSend: false) == .passThrough)
    }

    @Test func commandReturnModeSendsOnlyWithCommandAndNoShiftOrOption() {
        #expect(action(.command, shortcut: .commandReturn) == .send)
        #expect(action([.command, .control], shortcut: .commandReturn) == .send)
        #expect(action(.command, canSend: false, shortcut: .commandReturn) == .ignore)
        #expect(action([], shortcut: .commandReturn) == .passThrough)
        #expect(action([], canSend: false, shortcut: .commandReturn) == .passThrough)
        #expect(action(.shift, shortcut: .commandReturn) == .passThrough)
        #expect(action(.option, shortcut: .commandReturn) == .passThrough)
        #expect(action(.control, shortcut: .commandReturn) == .passThrough)
        #expect(action([.shift, .command], shortcut: .commandReturn) == .passThrough)
        #expect(action([.option, .command], shortcut: .commandReturn) == .passThrough)
    }
}

#if os(macOS)
import AppKit

@MainActor
@Suite(.serialized) struct ComposerReturnKeyRenderTests {
    private struct ComposerHarness: View {
        @State var text = "hello"
        let onSend: () -> Void

        var body: some View {
            RemiComposer(
                text: $text,
                promptWaiting: false,
                onSend: onSend,
                onInterrupt: nil
            ) {
                EmptyView()
            }
            .padding()
        }
    }

    @MainActor
    private final class OffscreenComposer {
        let host: NSView
        let window: NSWindow

        init(_ view: some View, size: CGSize = CGSize(width: 520, height: 120)) {
            _ = NSApplication.shared
            NSApp.setActivationPolicy(.prohibited)
            host = NSHostingView(rootView: view.frame(width: size.width, height: size.height))
            host.frame = CGRect(origin: .zero, size: size)
            window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.setFrameOrigin(CGPoint(x: -12000, y: -12000))
            window.contentView = host
        }

        func settle() async throws {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(120))
            host.layoutSubtreeIfNeeded()
        }

        func close() {
            #expect(!window.isVisible)
            window.contentView = nil
        }

        func focusMessageField() throws -> NSTextView {
            func find(_ view: NSView) -> NSTextField? {
                if let field = view as? NSTextField, field.isEditable { return field }
                return view.subviews.lazy.compactMap(find).first
            }
            func findText(_ view: NSView) -> NSTextView? {
                view as? NSTextView ?? view.subviews.lazy.compactMap(findText).first
            }
            let target: NSView = try #require(find(host) ?? findText(host))
            #expect(window.makeFirstResponder(target))
            return try #require(window.firstResponder as? NSTextView)
        }

        func pressReturn(modifiers: NSEvent.ModifierFlags = []) throws {
            window.sendEvent(try #require(NSEvent.keyEvent(
                with: .keyDown,
                location: .zero,
                modifierFlags: modifiers,
                timestamp: 0,
                windowNumber: window.windowNumber,
                context: nil,
                characters: "\r",
                charactersIgnoringModifiers: "\r",
                isARepeat: false,
                keyCode: 36
            )))
        }
    }

    @Test func returnKeySettingControlsRealRemiComposerSubmission() async throws {
        let defaults = UserDefaults.standard
        let key = RemiComposerSendShortcut.preferenceKey
        let previous = defaults.object(forKey: key)
        defer {
            if let previous { defaults.set(previous, forKey: key) }
            else { defaults.removeObject(forKey: key) }
        }

        var sends = 0
        defaults.set(RemiComposerSendShortcut.returnKey.rawValue, forKey: key)
        let defaultView = OffscreenComposer(ComposerHarness { sends += 1 })
        defer { defaultView.close() }
        try await defaultView.settle()
        _ = try defaultView.focusMessageField()
        try defaultView.pressReturn()
        try await defaultView.settle()
        #expect(sends == 1)

        sends = 0
        defaults.set(RemiComposerSendShortcut.commandReturn.rawValue, forKey: key)
        let commandView = OffscreenComposer(ComposerHarness { sends += 1 })
        defer { commandView.close() }
        try await commandView.settle()
        _ = try commandView.focusMessageField()
        try commandView.pressReturn()
        try await commandView.settle()
        #expect(sends == 0)

        try commandView.pressReturn(modifiers: .command)
        try await commandView.settle()
        #expect(sends == 1)
    }

    @Test func fieldEditorMarkedTextIsDetectedByCompositionHelperAndUnmarkedReturnSends() async throws {
        // Offscreen NSWindow instances never become NSApp.keyWindow without ordering on screen,
        // so this checks the exact NSTextInputClient inspection helper against the composer's
        // live field editor and feeds that result into RemiComposerReturnKey.action.
        let defaults = UserDefaults.standard
        let key = RemiComposerSendShortcut.preferenceKey
        let previous = defaults.object(forKey: key)
        defer {
            if let previous { defaults.set(previous, forKey: key) }
            else { defaults.removeObject(forKey: key) }
        }
        defaults.set(RemiComposerSendShortcut.returnKey.rawValue, forKey: key)

        var sends = 0
        let view = OffscreenComposer(ComposerHarness { sends += 1 })
        defer { view.close() }
        try await view.settle()
        let editor = try view.focusMessageField()
        editor.setMarkedText(
            "あ",
            selectedRange: NSRange(location: 0, length: 1),
            replacementRange: NSRange(location: NSNotFound, length: 0)
        )
        #expect(editor.hasMarkedText())
        #expect(RemiComposerReturnKey.isComposingText(in: view.window))
        #expect(RemiComposerReturnKey.action(
            modifiers: [],
            canSend: true,
            isComposing: RemiComposerReturnKey.isComposingText(in: view.window)
        ) == .passThrough)
        #expect(RemiComposerReturnKey.action(
            modifiers: .command,
            canSend: true,
            isComposing: RemiComposerReturnKey.isComposingText(in: view.window),
            shortcut: .commandReturn
        ) == .passThrough)

        editor.unmarkText()
        #expect(!editor.hasMarkedText())
        #expect(!RemiComposerReturnKey.isComposingText(in: view.window))
        #expect(RemiComposerReturnKey.action(
            modifiers: [],
            canSend: true,
            isComposing: RemiComposerReturnKey.isComposingText(in: view.window)
        ) == .send)
        try view.pressReturn()
        try await view.settle()
        #expect(sends == 1)
    }
}
#endif
