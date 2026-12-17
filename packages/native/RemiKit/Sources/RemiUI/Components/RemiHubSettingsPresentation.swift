import RemiKit
import SwiftUI

public struct RemiHubSettingsPresentation {
    public struct Row: Identifiable {
        public let setting: HubConfigSetting
        public let editable: Bool

        public var id: String { setting.key }
        public var title: String { safe(setting.title) }
        public var description: String { safe(setting.description) }
        public var key: String { safe(setting.key) }
        public var value: String { format(setting.value) }
        public var defaultValue: String { format(setting.defaultValue) }
        public var applies: String {
            setting.appliesAt == "new-session" ? "Applies to new sessions" : "When changes apply is unknown"
        }
        /// The whole numbers the hub accepts, from the registry's `min` and `max` clamped to the
        /// integers JSON carries exactly, with the unit; nil for other types or an unbounded range.
        public var allowedRange: String? {
            guard setting.type == "integer" else { return nil }
            let limit = 9_007_199_254_740_991
            let low = setting.min.map { Swift.max($0, -limit) }
            let high = setting.max.map { Swift.min($0, limit) }
            let unit = setting.unit.map { " \(safe($0))" } ?? ""
            switch (low, high) {
            case let (low?, high?): return "\(low) to \(high)\(unit)"
            case let (low?, nil): return "\(low)\(unit) or more"
            case let (nil, high?): return "\(high)\(unit) or less"
            case (nil, nil): return nil
            }
        }
        /// The inline message for a draft the hub would refuse, naming the range when there is one.
        public var integerProblem: String {
            allowedRange.map { "Enter a whole number. Allowed: \($0)." } ?? "Enter a whole number."
        }
        public var override: String? {
            switch setting.overriddenBy {
            case "environment": "The hub’s environment overrides this value."
            case nil: nil
            default: "The hub reports an override."
            }
        }

        private func format(_ value: HubConfigValue) -> String {
            switch value {
            case .boolean(let flag): return flag ? "On" : "Off"
            case .integer(let number):
                if let unit = setting.unit { return "\(number) \(safe(unit))" }
                return String(number)
            case .unsupported: return "Unavailable in this version of Remi"
            }
        }
    }

    public struct Group: Identifiable {
        public let id: String
        public let title: String
        public let rows: [Row]
    }

    public let groups: [Group]
    public let invalidFile: String?
    public let grantCommand: String?
    public let unknownKeys: [String]

    public init(snapshot: HubConfigSnapshot, appFingerprint: String, search: String = "") {
        let terms = search.split(whereSeparator: \.isWhitespace)
        var seen = Set<String>()
        let settings = snapshot.settings.prefix(64).filter { setting in
            !setting.key.isEmpty && seen.insert(setting.key).inserted && terms.allSatisfy { term in
                if term == "@modified" { return setting.modified }
                return [setting.key, setting.title, setting.description].contains {
                    $0.localizedCaseInsensitiveContains(term)
                }
            }
        }
        let grouped = Dictionary(grouping: settings, by: \.group)
        groups = grouped.keys.sorted().map { group in
            let rows = (grouped[group] ?? []).sorted {
                ($0.order, $0.key) < ($1.order, $1.key)
            }.map {
                Row(setting: $0, editable: snapshot.file.valid && snapshot.canWrite && $0.writable && $0.supportsEditing)
            }
            return Group(id: group, title: safe(group), rows: rows)
        }
        if snapshot.file.valid {
            invalidFile = nil
        } else {
            invalidFile = snapshot.file.error.map { safe($0.message) } ?? "The hub could not load config.toml."
        }
        let fingerprint = LocalHubResponder(port: 0, authRequired: true, fingerprint: appFingerprint)
        grantCommand = snapshot.file.valid && !snapshot.canWrite && fingerprint.canAdd
            ? "remi keys grant \(appFingerprint) settings" : nil
        unknownKeys = snapshot.unknownKeys.prefix(16).map { safe($0) }
    }

    public static func noticeText(_ notice: LocalHubConfigState.Notice) -> String { safe(notice.message) }
}

private func safe(_ text: String) -> String {
    RemiDisplayText.escape(String(text.unicodeScalars.prefix(400)))
}

/// Read-only registry information shared by the editor and its headless render test.
public struct RemiHubSettingDetails: View {
    let row: RemiHubSettingsPresentation.Row
    let fileValid: Bool

    public init(row: RemiHubSettingsPresentation.Row, fileValid: Bool) {
        self.row = row
        self.fileValid = fileValid
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: row.title).font(.headline)
                .accessibilityAddTraits(.isHeader)
            Text(verbatim: row.key).font(.system(.caption, design: .monospaced))
                .textSelection(.enabled)
            Text(verbatim: row.description)
            if fileValid {
                Text("Current value: \(row.value)")
            } else if row.setting.invalidInFile == true {
                Text("The value in config.toml is invalid.")
            }
            Text("Default: \(row.defaultValue)")
            if let range = row.allowedRange { Text("Allowed: \(range)") }
            if row.setting.modified, fileValid { Text("Modified") }
            if row.setting.setInFile { Text("Set in config.toml") }
            Text(verbatim: row.applies)
            if let override = row.override { Text(verbatim: override) }
            if !row.setting.supportsEditing { Text("Read-only in this version of Remi") }
        }
        .font(.callout)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
