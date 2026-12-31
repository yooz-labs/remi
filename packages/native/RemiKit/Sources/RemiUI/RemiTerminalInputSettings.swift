import SwiftUI

/// Global default for interactive terminal input across iPhone, iPad, and Mac.
public enum RemiTerminalInputPreference {
    public static let key = "remi.terminal.interactive-input"
    public static let defaultValue = false
    public static let explanation =
        "Off by default (read-only). Temporary per-session unlock remains available in the Terminal pane. Live keystrokes go directly to the terminal and bypass chat guards."
}

/// Persisted global switch for interactive terminal input, shared by iPhone/iPad and Mac Preferences.
public struct RemiTerminalInputSetting: View {
    @AppStorage(RemiTerminalInputPreference.key) private var isEnabled = RemiTerminalInputPreference.defaultValue

    public init() {}

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            Toggle("Allow terminal input", isOn: $isEnabled)
            Text(RemiTerminalInputPreference.explanation)
                #if os(macOS)
                .font(.callout)
                #else
                .font(.footnote)
                #endif
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
