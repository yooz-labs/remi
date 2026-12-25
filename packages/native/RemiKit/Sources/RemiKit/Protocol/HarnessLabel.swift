import Foundation
import RemiPush

/// How the app writes a harness's name, everywhere. A label only: nothing is decided by it.
public enum HarnessLabel {
    private static let longest = 16

    public static func name(_ harness: String) -> String {
        switch harness.lowercased() {
        case "claude": "Claude Code"
        case "codex": "Codex"
        case "agy": "Antigravity"
        case "opencode": "OpenCode"
        default: unknown(harness)
        }
    }

    /// The harness that a small card leaves unnamed.
    public static func isUsual(_ harness: String) -> Bool { harness.lowercased() == "claude" }

    /// Its own name. Another machine chose it, so it is cut and shown on one line without control or
    /// direction characters. The cut comes first and by code point, so it never splits an escape.
    private static func unknown(_ harness: String) -> String {
        let points = harness.unicodeScalars
        var cut = String.UnicodeScalarView()
        cut.append(contentsOf: points.prefix(longest))
        return PushDisplayText.escape(String(cut))
            .replacingOccurrences(of: "\n", with: "\\u000A")
            .replacingOccurrences(of: "\t", with: "\\u0009")
    }
}
