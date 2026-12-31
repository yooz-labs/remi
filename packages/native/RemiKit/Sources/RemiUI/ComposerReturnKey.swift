import SwiftUI
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

/// Which hardware keyboard shortcut sends a message in the composer and Board quick composer.
public enum RemiComposerSendShortcut: String, CaseIterable, Sendable {
    case returnKey = "return"
    case commandReturn = "command_return"

    public static let preferenceKey = "remi.composer.send-shortcut"
    public static let defaultValue: Self = .returnKey

    public var title: String {
        switch self {
        case .returnKey: "Return"
        case .commandReturn: "Command+Return"
        }
    }

    public var detail: String {
        switch self {
        case .returnKey: "Return sends; Shift+Return inserts a new line."
        case .commandReturn: "Command+Return sends; Return inserts a new line."
        }
    }

    public static func resolve(rawValue: String) -> Self {
        Self(rawValue: rawValue) ?? .defaultValue
    }
}

public struct RemiComposerSendShortcutSetting: View {
    @AppStorage(RemiComposerSendShortcut.preferenceKey)
    private var rawValue = RemiComposerSendShortcut.defaultValue.rawValue

    public init() {}

    private var selection: Binding<RemiComposerSendShortcut> {
        Binding(
            get: { RemiComposerSendShortcut.resolve(rawValue: rawValue) },
            set: { rawValue = $0.rawValue }
        )
    }

    public var body: some View {
        Picker("Send with keyboard", selection: selection) {
            ForEach(RemiComposerSendShortcut.allCases, id: \.self) { choice in
                Text(choice.title).tag(choice)
            }
        }
    }
}

/// What the Return key does with a hardware keyboard in the message field. By default Return
/// sends and Shift+Return (or Option+Return) starts a new line. In Command+Return mode,
/// Command+Return sends and plain Return (as well as Shift, Option, or Control+Return)
/// starts a new line.
///
/// Kept apart from the view so the rule is tested.
public enum RemiComposerReturnKey {
    public enum Action: Equatable, Sendable {
        /// Send the message.
        case send
        /// Leave the key to the text field: a new line, or confirming an input method's text.
        case passThrough
        /// Do nothing: Return with nothing to send must not add a blank line.
        case ignore
    }

    /// `isComposing` is true while an input method (Japanese, Chinese, Korean, accents) has
    /// text it has not committed yet; Return then confirms that text and must not send.
    public static func action(
        modifiers: EventModifiers,
        canSend: Bool,
        isComposing: Bool,
        shortcut: RemiComposerSendShortcut = .defaultValue
    ) -> Action {
        if isComposing { return .passThrough }
        if modifiers.contains(.shift) || modifiers.contains(.option) { return .passThrough }
        switch shortcut {
        case .returnKey:
            return canSend ? .send : .ignore
        case .commandReturn:
            guard modifiers.contains(.command) else { return .passThrough }
            return canSend ? .send : .ignore
        }
    }

    /// Whether the active text input responder is holding uncommitted input-method text.
    /// On macOS, any text input responder is asked rather than only `NSTextView`, since the
    /// field editor's class is the system's to change.
    @MainActor
    public static var isComposingText: Bool {
        #if os(macOS)
        return isComposingText(in: NSApp.currentEvent?.window ?? NSApp.keyWindow ?? NSApp.mainWindow)
        #elseif os(iOS)
        for scene in UIApplication.shared.connectedScenes {
            guard scene.activationState == .foregroundActive,
                  let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows where window.isKeyWindow {
                if let responder = findFirstResponder(in: window),
                   let textInput = responder as? UITextInput,
                   textInput.markedTextRange != nil {
                    return true
                }
            }
        }
        return false
        #else
        return false
        #endif
    }

    #if os(macOS)
    @MainActor
    static func isComposingText(in window: NSWindow?) -> Bool {
        (window?.firstResponder as? NSTextInputClient)?.hasMarkedText() ?? false
    }
    #endif

    #if os(iOS)
    @MainActor
    private static func findFirstResponder(in view: UIView) -> UIResponder? {
        if view.isFirstResponder { return view }
        for subview in view.subviews {
            if let responder = findFirstResponder(in: subview) { return responder }
        }
        return nil
    }
    #endif

    #if os(macOS)
    /// The modifier keys held now, for a handler (`onSubmit`) that is not given them.
    public static var heldModifiers: EventModifiers {
        let flags = NSEvent.modifierFlags
        var modifiers: EventModifiers = []
        if flags.contains(.shift) { modifiers.insert(.shift) }
        if flags.contains(.option) { modifiers.insert(.option) }
        if flags.contains(.command) { modifiers.insert(.command) }
        if flags.contains(.control) { modifiers.insert(.control) }
        return modifiers
    }
    #endif
}
