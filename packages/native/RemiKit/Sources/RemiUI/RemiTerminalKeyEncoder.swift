import Foundation
import RemiKit
import SwiftUI
#if os(iOS)
import UIKit
#endif

/// Pure encoder mapping text, special keys, and hardware keyboard events into bounded UTF-8
/// terminal byte sequences (`session_terminal_input`).
public enum RemiTerminalKeyEncoder {
    public enum SpecialKey: String, CaseIterable, Sendable, Identifiable {
        case escape
        case tab
        case ctrlC
        case up
        case down
        case left
        case right
        case enter
        case shiftTab
        case backspace
        case home
        case end
        case pageUp
        case pageDown

        public var id: String { rawValue }

        /// Keys shown in the compact special-keys bar.
        public static let barKeys: [SpecialKey] = [
            .escape, .tab, .ctrlC, .up, .down, .left, .right, .enter,
        ]

        public var bytes: Data {
            switch self {
            case .escape: Data([0x1B])
            case .tab: Data([0x09])
            case .ctrlC: Data([0x03])
            case .up: Data([0x1B, 0x5B, 0x41])
            case .down: Data([0x1B, 0x5B, 0x42])
            case .left: Data([0x1B, 0x5B, 0x44])
            case .right: Data([0x1B, 0x5B, 0x43])
            case .enter: Data([0x0D])
            case .shiftTab: Data([0x1B, 0x5B, 0x5A])
            case .backspace: Data([0x7F])
            case .home: Data([0x1B, 0x5B, 0x48])
            case .end: Data([0x1B, 0x5B, 0x46])
            case .pageUp: Data([0x1B, 0x5B, 0x35, 0x7E])
            case .pageDown: Data([0x1B, 0x5B, 0x36, 0x7E])
            }
        }

        public var shortLabel: String? {
            switch self {
            case .escape: "Esc"
            case .tab: "Tab"
            case .ctrlC: "Ctrl+C"
            case .shiftTab: "Shift+Tab"
            case .backspace: "Del"
            case .home: "Home"
            case .end: "End"
            case .pageUp: "PgUp"
            case .pageDown: "PgDn"
            case .up, .down, .left, .right, .enter: nil
            }
        }

        public var systemImage: String? {
            switch self {
            case .up: "arrow.up"
            case .down: "arrow.down"
            case .left: "arrow.left"
            case .right: "arrow.right"
            case .enter: "return"
            default: nil
            }
        }

        public var accessibilityLabel: String {
            switch self {
            case .escape: "Escape"
            case .tab: "Tab"
            case .ctrlC: "Control C"
            case .up: "Up arrow"
            case .down: "Down arrow"
            case .left: "Left arrow"
            case .right: "Right arrow"
            case .enter: "Enter"
            case .shiftTab: "Shift Tab"
            case .backspace: "Backspace"
            case .home: "Home"
            case .end: "End"
            case .pageUp: "Page Up"
            case .pageDown: "Page Down"
            }
        }
    }

    /// Normalizes `\r\n` and `\n` to `\r` (0x0D), drops NUL (0x00) and C1 controls (U+0080...U+009F),
    /// and splits into UTF-8 scalar-aligned chunks of at most `maxChunkBytes` (default 256) bytes.
    public static func encodeText(_ text: String, maxChunkBytes: Int = TerminalViewLimits.inputBytes) -> [Data] {
        guard maxChunkBytes >= 1, !text.isEmpty else { return [] }
        var chunks: [Data] = []
        var current = Data()
        var previousWasCR = false

        for scalar in text.unicodeScalars {
            let value = scalar.value
            if value == 0x0A {
                if previousWasCR {
                    previousWasCR = false
                    continue
                }
                appendScalarBytes([0x0D], into: &current, chunks: &chunks, maxChunkBytes: maxChunkBytes)
                continue
            }
            previousWasCR = (value == 0x0D)
            if value == 0x00 || (0x80...0x9F).contains(value) {
                continue
            }
            let encoded = Array(String(scalar).utf8)
            appendScalarBytes(encoded, into: &current, chunks: &chunks, maxChunkBytes: maxChunkBytes)
        }
        if !current.isEmpty {
            chunks.append(current)
        }
        return chunks
    }

    private static func appendScalarBytes(
        _ bytes: [UInt8], into current: inout Data, chunks: inout [Data], maxChunkBytes: Int
    ) {
        guard bytes.count <= maxChunkBytes else { return }
        if !current.isEmpty && current.count + bytes.count > maxChunkBytes {
            chunks.append(current)
            current = Data()
        }
        current.append(contentsOf: bytes)
    }

    /// Maps a control chord letter or bracket (`a`..`z`, `A`..`Z`, `[`, `\`, `]`) to its C0 byte.
    public static func encodeControlCharacter(_ character: Character) -> Data? {
        guard let scalar = character.unicodeScalars.first, character.unicodeScalars.count == 1 else {
            return nil
        }
        switch scalar.value {
        case 0x61...0x7A:
            return Data([UInt8(scalar.value - 0x60)])
        case 0x41...0x5A:
            return Data([UInt8(scalar.value - 0x40)])
        case 0x5B:
            return Data([0x1B])
        case 0x5C:
            return Data([0x1C])
        case 0x5D:
            return Data([0x1D])
        case 0x01...0x1D:
            return Data([UInt8(scalar.value)])
        default:
            return nil
        }
    }

    /// Encodes a SwiftUI `KeyPress` into terminal bytes (first chunk). Returns nil for Command
    /// shortcuts and unmapped keys so app and system shortcuts remain intact.
    public static func encodeKeyPress(
        key: KeyEquivalent, characters: String, modifiers: EventModifiers
    ) -> Data? {
        encodeKeyPressChunks(key: key, characters: characters, modifiers: modifiers).first
    }

    /// Encodes a SwiftUI `KeyPress` into one or more bounded (<= 256 B) terminal byte chunks.
    /// Returns an empty array for Command shortcuts and unmapped keys.
    public static func encodeKeyPressChunks(
        key: KeyEquivalent, characters: String, modifiers: EventModifiers
    ) -> [Data] {
        if modifiers.contains(.command) { return [] }

        if modifiers.contains(.control) {
            if let mapped = encodeControlCharacter(key.character) {
                return [mapped]
            }
            if let first = characters.first, let mapped = encodeControlCharacter(first) {
                return [mapped]
            }
            return []
        }

        if (key == .tab && modifiers.contains(.shift)) || characters == "\u{19}" {
            return [SpecialKey.shiftTab.bytes]
        }

        switch key {
        case .return: return [SpecialKey.enter.bytes]
        case .escape: return [SpecialKey.escape.bytes]
        case .tab: return [SpecialKey.tab.bytes]
        case .delete: return [SpecialKey.backspace.bytes]
        case .upArrow: return [SpecialKey.up.bytes]
        case .downArrow: return [SpecialKey.down.bytes]
        case .leftArrow: return [SpecialKey.left.bytes]
        case .rightArrow: return [SpecialKey.right.bytes]
        case .home: return [SpecialKey.home.bytes]
        case .end: return [SpecialKey.end.bytes]
        case .pageUp: return [SpecialKey.pageUp.bytes]
        case .pageDown: return [SpecialKey.pageDown.bytes]
        default: break
        }

        if key == .space && characters.isEmpty {
            return [Data([0x20])]
        }
        guard !characters.isEmpty else { return [] }
        // Ignore AppKit private-use function key scalars (F1-F35, Help, etc.).
        if characters.unicodeScalars.count == 1,
           let scalar = characters.unicodeScalars.first,
           (0xF700...0xF8FF).contains(scalar.value) {
            return []
        }
        return encodeText(characters)
    }

    #if os(iOS)
    /// Strictly partitioned hardware-key handler for UIKit `pressesBegan`: handles ONLY non-text
    /// navigation/control keys so Return, Backspace, printable text, Command shortcuts, and IME
    /// keys flow through `super.pressesBegan` and `UIKeyInput` once with zero double-delivery.
    public static func encodeHardwareKey(
        keyCode: UIKeyboardHIDUsage,
        charactersIgnoringModifiers: String,
        modifierFlags: UIKeyModifierFlags
    ) -> Data? {
        if modifierFlags.contains(.command) { return nil }

        if modifierFlags.contains(.control) {
            guard let first = charactersIgnoringModifiers.first else { return nil }
            return encodeControlCharacter(first)
        }

        switch keyCode {
        case .keyboardEscape:
            return SpecialKey.escape.bytes
        case .keyboardTab:
            return modifierFlags.contains(.shift) ? SpecialKey.shiftTab.bytes : SpecialKey.tab.bytes
        case .keyboardUpArrow:
            return SpecialKey.up.bytes
        case .keyboardDownArrow:
            return SpecialKey.down.bytes
        case .keyboardLeftArrow:
            return SpecialKey.left.bytes
        case .keyboardRightArrow:
            return SpecialKey.right.bytes
        case .keyboardHome:
            return SpecialKey.home.bytes
        case .keyboardEnd:
            return SpecialKey.end.bytes
        case .keyboardPageUp:
            return SpecialKey.pageUp.bytes
        case .keyboardPageDown:
            return SpecialKey.pageDown.bytes
        default:
            return nil
        }
    }
    #endif
}
