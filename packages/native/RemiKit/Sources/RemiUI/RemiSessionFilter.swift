import Foundation
import RemiKit

/// Identifies one profile on one machine for session-list filtering (#1789, ADR 0051 A6).
public struct RemiProfileFilterKey: Hashable, Sendable {
    public let machineID: String
    public let profileID: String

    public init(machineID: String, profileID: String) {
        self.machineID = machineID
        self.profileID = profileID
    }
}

/// One selectable value of the session-list profile filter chip (ADR 0051 A6, A14).
public struct RemiProfileFilterOption: Identifiable, Hashable, Sendable {
    public var id: RemiProfileFilterKey { key }
    public let key: RemiProfileFilterKey
    public let label: String
    public let machineName: String
    /// `"Work · Studio"` when the same label repeats across machines in view, else `"Work"`.
    public let disambiguatedTitle: String

    public var spokenName: String { "\(label) on \(machineName)" }
}

/// Derives profile filter choices, matching and empty/gone copy from session summaries alone.
/// Filters session lists only, never the Inbox, notifications or menu bar counts (ADR 0051 A6).
public enum RemiProfileFilter {
    /// Returns the profiles present in view, or an empty list when no machine in view lists
    /// `session_profiles` with a non-default profile (the chip stays hidden).
    public static func options(
        in sessions: [RemiSessionSummary],
        machines: [RemiMachineSummary] = [],
        machineKey: String? = nil
    ) -> [RemiProfileFilterOption] {
        let scoped = machineKey.map { key in sessions.filter { $0.machineID == key } } ?? sessions
        guard scoped.contains(where: { $0.profileBadge?.sharesNondefault == true }) else { return [] }
        let uniqueMachineNames = RemiMachineStripPresentation.uniqueLabels(for: machines)

        var seen = Set<RemiProfileFilterKey>()
        var raw: [(key: RemiProfileFilterKey, label: String, machineName: String)] = []
        for session in scoped {
            guard let badge = session.profileBadge, !badge.isRemoved else { continue }
            let key = RemiProfileFilterKey(machineID: session.machineID, profileID: badge.profileID)
            guard seen.insert(key).inserted else { continue }
            let machineName = uniqueMachineNames[session.machineID] ?? session.machineName
            raw.append((key: key, label: badge.label, machineName: machineName))
        }
        guard raw.contains(where: { $0.key.profileID != AccountProfileID.builtInDefault }) else { return [] }
        // Built-in default first per machine, preserving discovery order otherwise.
        let ordered = raw.filter { $0.key.profileID == AccountProfileID.builtInDefault }
            + raw.filter { $0.key.profileID != AccountProfileID.builtInDefault }

        var labelMachines: [String: Set<String>] = [:]
        for item in ordered { labelMachines[item.label, default: []].insert(item.key.machineID) }

        return ordered.map { item in
            let repeats = (labelMachines[item.label]?.count ?? 0) > 1
            let title = repeats ? "\(item.label) · \(item.machineName)" : item.label
            return RemiProfileFilterOption(
                key: item.key,
                label: item.label,
                machineName: item.machineName,
                disambiguatedTitle: title
            )
        }
    }

    public static func matches(_ session: RemiSessionSummary, selection: RemiProfileFilterKey?) -> Bool {
        guard let selection else { return true }
        guard session.machineID == selection.machineID else { return false }
        return session.profileBadge?.profileID == selection.profileID
    }

    /// Reconciles the chosen profile against the profiles still in view. If the chosen profile
    /// disappeared from its machine, resets to All and returns the gone notice (ADR 0051 A6).
    public static func reconcile(
        selection: RemiProfileFilterKey?,
        remembered: RemiProfileFilterOption?,
        options: [RemiProfileFilterOption]
    ) -> (selection: RemiProfileFilterKey?, goneNotice: String?) {
        guard let selection else { return (nil, nil) }
        if options.contains(where: { $0.key == selection }) { return (selection, nil) }
        let notice = remembered.map { "\($0.label) is no longer shared by \($0.machineName)" }
        return (nil, notice)
    }

    public static func emptyMessage(for option: RemiProfileFilterOption) -> String {
        "No sessions in \(option.label) on \(option.machineName)"
    }

    public static func accessibilityLabel(selected: RemiProfileFilterOption?) -> String {
        guard let selected else { return "Profile filter, all profiles" }
        return "Profile filter, \(selected.label) on \(selected.machineName)"
    }
}

/// The drawer's local session filter: a machine, a profile and a text query, all optional.
public enum RemiSessionFilter {
    /// `machineKey` nil keeps every machine; `profileKey` nil keeps every profile. A trimmed,
    /// non-empty `query` keeps sessions whose name, project, project path, machine name, profile
    /// label or last message contains it, ignoring case and diacritics. Input order is preserved.
    public static func apply(
        to sessions: [RemiSessionSummary],
        query: String,
        machineKey: String?,
        profileKey: RemiProfileFilterKey? = nil
    ) -> [RemiSessionSummary] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return sessions.filter { session in
            if let machineKey, session.machineID != machineKey { return false }
            if !RemiProfileFilter.matches(session, selection: profileKey) { return false }
            guard !needle.isEmpty else { return true }
            let fields = [
                session.name,
                session.project,
                session.projectPath,
                session.machineName,
                session.profileBadge?.headerText,
                session.lastMessage,
            ]
            return fields.contains { field in
                guard let field else { return false }
                return field.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) != nil
            }
        }
    }
}
