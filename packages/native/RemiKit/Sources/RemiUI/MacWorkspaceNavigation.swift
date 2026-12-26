import SwiftUI

public struct RemiMacColumnLayout: Equatable, Sendable {
    public let visibility: NavigationSplitViewVisibility
    public let expandedVisibility: NavigationSplitViewVisibility

    public init(
        visibility: NavigationSplitViewVisibility,
        expandedVisibility: NavigationSplitViewVisibility
    ) {
        self.visibility = visibility
        self.expandedVisibility = expandedVisibility
    }

    /// A short string for scene storage: the two visibilities, so a relaunched window opens the
    /// way it was left.
    public var storageValue: String {
        "\(Self.name(of: visibility)),\(Self.name(of: expandedVisibility))"
    }

    /// The layout `storageValue` wrote, or nil for an empty, unknown or malformed string, so a
    /// bad value never changes the default.
    public init?(storageValue: String) {
        let parts = storageValue.split(separator: ",", omittingEmptySubsequences: false)
        guard parts.count == 2,
              let visibility = Self.visibility(named: String(parts[0])),
              let expanded = Self.visibility(named: String(parts[1]))
        else { return nil }
        self.init(visibility: visibility, expandedVisibility: expanded)
    }

    private static func name(of visibility: NavigationSplitViewVisibility) -> String {
        switch visibility {
        case .all: "all"
        case .doubleColumn: "double"
        case .detailOnly: "detail"
        default: "automatic"
        }
    }

    private static func visibility(named name: String) -> NavigationSplitViewVisibility? {
        switch name {
        case "all": .all
        case "double": .doubleColumn
        case "detail": .detailOnly
        case "automatic": .automatic
        default: nil
        }
    }

    /// The layout with the navigation columns showing: a conversation-only layout returns to
    /// the columns it was expanded from; any other layout is unchanged. Go to Inbox uses it,
    /// because the Inbox lives in the middle column.
    public func revealingNavigation() -> Self {
        guard visibility == .detailOnly else { return self }
        let target = expandedVisibility == .detailOnly ? NavigationSplitViewVisibility.all : expandedVisibility
        return Self(visibility: target, expandedVisibility: target)
    }

    /// A conversation-only layout needs a conversation. When the selected session no longer
    /// exists the navigation columns come back, so the window is never left on an empty detail.
    public func validated(sessionExists: Bool) -> Self {
        sessionExists ? self : revealingNavigation()
    }

    public func togglingMachines() -> Self {
        switch visibility {
        case .all:
            Self(visibility: .doubleColumn, expandedVisibility: .doubleColumn)
        case .doubleColumn:
            Self(visibility: .all, expandedVisibility: .all)
        default:
            Self(visibility: .all, expandedVisibility: .all)
        }
    }

    public func togglingNavigation() -> Self {
        if visibility == .detailOnly {
            return Self(visibility: expandedVisibility, expandedVisibility: expandedVisibility)
        }
        let remembered = visibility == .all || visibility == .doubleColumn
            ? visibility
            : expandedVisibility
        return Self(visibility: .detailOnly, expandedVisibility: remembered)
    }
}

public enum RemiOrderedSelection {
    public static func shifted<ID: Equatable>(
        selection: ID?,
        orderedIDs: [ID],
        offset: Int
    ) -> ID? {
        guard !orderedIDs.isEmpty else { return nil }
        guard offset != 0 else { return selection ?? orderedIDs.first }
        let currentIndex = selection.flatMap { orderedIDs.firstIndex(of: $0) }
            ?? (offset >= 0 ? -1 : orderedIDs.count)
        let normalizedOffset = ((offset % orderedIDs.count) + orderedIDs.count)
            % orderedIDs.count
        let nextIndex = (currentIndex + normalizedOffset + orderedIDs.count)
            % orderedIDs.count
        return orderedIDs[nextIndex]
    }
}

public enum RemiSessionScope: String, CaseIterable, Hashable, Sendable {
    case all
    case needsYou
    case live
    case stored

    public func includes(_ session: RemiSessionSummary) -> Bool {
        switch self {
        case .all: true
        case .needsYou: session.status == .needsYou
        case .live: session.isLive
        case .stored: !session.isLive
        }
    }

    public func count(in sessions: [RemiSessionSummary]) -> Int {
        sessions.count(where: includes)
    }
}

public enum RemiSessionTriage {
    public static func filtered(
        sessions: [RemiSessionSummary],
        scope: RemiSessionScope,
        query: String,
        profileKey: RemiProfileFilterKey? = nil
    ) -> [RemiSessionSummary] {
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return sessions.filter { session in
            guard scope.includes(session) else { return false }
            guard RemiProfileFilter.matches(session, selection: profileKey) else { return false }
            guard !trimmedQuery.isEmpty else { return true }
            return session.name.localizedCaseInsensitiveContains(trimmedQuery)
                || session.project.localizedCaseInsensitiveContains(trimmedQuery)
                || session.projectPath.localizedCaseInsensitiveContains(trimmedQuery)
                || session.harness.localizedCaseInsensitiveContains(trimmedQuery)
                || (session.profileBadge?.headerText.localizedCaseInsensitiveContains(trimmedQuery) ?? false)
                || (session.lastMessage?.localizedCaseInsensitiveContains(trimmedQuery) ?? false)
        }
    }

    public static func reconciledSelection(
        selection: String?,
        visibleSessionIDs: [String]
    ) -> String? {
        guard !visibleSessionIDs.isEmpty else { return nil }
        if let selection, visibleSessionIDs.contains(selection) { return selection }
        return visibleSessionIDs.first
    }

    public static func nextAttentionSessionID(
        selection: String?,
        sessions: [RemiSessionSummary]
    ) -> String? {
        RemiOrderedSelection.shifted(
            selection: selection,
            orderedIDs: sessions.filter { $0.status == .needsYou }.map(\.id),
            offset: 1
        )
    }
}

public enum RemiMacCompactDestination: Equatable, Sendable {
    case machines
    case sessions
    case conversation

    public static func resolve(hasMachine: Bool, hasSession: Bool) -> Self {
        if hasSession { return .conversation }
        if hasMachine { return .sessions }
        return .machines
    }

    public var column: NavigationSplitViewColumn {
        switch self {
        case .machines: .sidebar
        case .sessions: .content
        case .conversation: .detail
        }
    }
}

/// What the Mac sidebar has selected: the cross-machine Inbox or one machine. The Inbox is a
/// view, not a place on a machine, so choosing it keeps the machine and session selection
/// that restore when the person leaves it.
public enum RemiMacSidebarSelection: Hashable, Sendable {
    case board
    case inbox
    case machine(String)

    /// The row to highlight: the Inbox while it is shown, otherwise the selected machine, or
    /// nothing when no machine is selected.
    public static func resolve(showsInbox: Bool, machineID: String, showsBoard: Bool = false) -> Self? {
        if showsBoard { return .board }
        if showsInbox { return .inbox }
        return machineID.isEmpty ? nil : .machine(machineID)
    }

    public var machineID: String? {
        if case .machine(let id) = self { id } else { nil }
    }
}
