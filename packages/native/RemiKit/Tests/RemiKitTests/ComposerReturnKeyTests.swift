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
