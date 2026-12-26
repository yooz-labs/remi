import Foundation

/// The text a drawer session row shows, kept apart from the view so it can be tested.
public struct PhoneDrawerSessionPresentation: Equatable, Sendable {
    /// The session name without a repeated machine prefix (#1647).
    public let title: String
    /// "project · machine", or only the machine when the project name repeats the
    /// session name.
    public let subtitle: String
    /// A complete label for VoiceOver, whatever the subtitle leaves out.
    public let accessibilityLabel: String
    /// True when the session's machine is unreachable and what the row shows is the
    /// last thing the phone knew. The row is dimmed and its subtitle says so in words.
    public let isLastKnown: Bool
    /// The profile badge on a line of its own, so a short label is never cut by the subtitle and
    /// a long one is cut at its end; nil while the machine shares only the default (#1788).
    public let profileLine: String?

    /// `machineLabel` replaces the machine name when machines share one. `now` and `locale`
    /// are injected so the relative last-activity time is deterministic in tests.
    public init(
        session: RemiSessionSummary,
        isLastKnown: Bool = false,
        machineLabel: String? = nil,
        now: Date = .now,
        locale: Locale = .current
    ) {
        let machineName = machineLabel ?? session.machineName
        self.isLastKnown = isLastKnown
        let trimmedName = session.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedProject = session.project.trimmingCharacters(in: .whitespacesAndNewlines)
        title = session.displayTitle
        let repeatsName = trimmedName.caseInsensitiveCompare(trimmedProject) == .orderedSame
            || title.caseInsensitiveCompare(trimmedProject) == .orderedSame
        var subtitle = repeatsName ? machineName : "\(session.project) · \(machineName)"
        let activity = session.lastActivityDate.map { min($0, now) }
        if let activity {
            subtitle += " · " + Self.relative(activity, to: now, style: .abbreviated, locale: locale)
        }
        profileLine = session.profileBadge?.rowText
        if isLastKnown { subtitle += " · Last known" }
        self.subtitle = subtitle
        var label = "\(session.name), project \(session.project), on \(machineName)"
        if session.profileBadge?.rowText != nil, let profile = session.profileBadge {
            label += ", " + profile.accessibilityLabel
        }
        if let usage = session.usage { label += ", " + usage.accessibilityLabel }
        if session.openQuestionCount > 0 {
            let count = session.openQuestionCount
            label += count == 1 ? ", 1 question waiting" : ", \(count) questions waiting"
        }
        if session.status == .working { label += ", working" }
        if let activity {
            label += ", last active " + Self.relative(activity, to: now, style: .full, locale: locale)
        }
        if isLastKnown { label += ", last known, machine offline" }
        accessibilityLabel = label
    }

    private static func relative(
        _ date: Date,
        to now: Date,
        style: RelativeDateTimeFormatter.UnitsStyle,
        locale: Locale
    ) -> String {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = style
        // Named, so a zero interval reads "now" and not "in 0s".
        formatter.dateTimeStyle = .named
        formatter.locale = locale
        return formatter.localizedString(for: date, relativeTo: now)
    }
}
