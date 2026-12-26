import Foundation

public struct ProfileUsageWindowPresentation: Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let reading: String
    public let fraction: Double?
    public let isAtWarningThreshold: Bool
    public let reset: String
    public let source: String
    let inlineSource: String
    public let age: String
    public let accessibilityValue: String
    let spokenName: String
    let spokenAge: String

    public init(
        _ window: ProfileUsageWindow,
        blocked: Bool,
        warningThreshold: Int? = nil,
        now: Date,
        timeZone: TimeZone = .current
    ) {
        id = window.id
        switch window.lengthMinutes {
        case 300: name = "5-hour"
        case 10_080: name = "Weekly"
        case let minutes? where minutes > 0: name = "\(minutes)-minute"
        default: name = "Usage window"
        }

        let resetDate = window.resetDate
        let expired = resetDate.map { $0 <= now } ?? false
        let spokenReading: String
        let resetTime = resetDate.map { ProfileUsageCopy.resetTime($0, now: now, timeZone: timeZone) }
        if blocked {
            reading = "Blocked by Codex"
            spokenReading = reading
            fraction = nil
        } else if expired, let resetDate, let resetTime {
            reading = "Reset \(resetTime.preposition) \(resetTime.text); no reading since"
            spokenReading = "Reset at \(ProfileUsageCopy.localTime(resetDate, timeZone: timeZone)); no reading since"
            fraction = nil
        } else if let used = window.usedPercent, (0...100).contains(used) {
            let rounded = Int(used)
            reading = rounded == 0 && used > 0 ? "under 1% used" : "\(rounded)% used"
            spokenReading = rounded == 0 && used > 0 ? "under 1 percent used" : "\(rounded) percent used"
            fraction = used / 100
        } else {
            reading = "Usage unknown"
            spokenReading = reading
            fraction = nil
        }

        isAtWarningThreshold = fraction != nil && warningThreshold.map {
            Int(window.usedPercent ?? 0) >= $0
        } == true

        switch (resetDate, resetTime) {
        case let (_, time?) where expired:
            reset = blocked ? "Reset \(time.preposition) \(time.text); no reading since" : ""
        case let (date?, time?):
            reset = time.today
                ? "Resets \(time.text), \(ProfileUsageCopy.until(date.timeIntervalSince(now)))"
                : "Resets \(time.text)"
        default:
            reset = "Reset time unknown"
        }

        let sourceCopy = ProfileUsageCopy.sources[window.source.name ?? ""]
        source = sourceCopy?.full ?? "Source unknown"
        inlineSource = sourceCopy?.short ?? source

        let elapsed = now.timeIntervalSince(window.observationDate)
        age = ProfileUsageCopy.ago(elapsed)
        spokenAge = ProfileUsageCopy.ago(elapsed, spoken: true)
        let spokenReset: String
        if let resetDate, !expired {
            let time = ProfileUsageCopy.localTime(resetDate, timeZone: timeZone)
            spokenReset = "Resets \(time), \(ProfileUsageCopy.until(resetDate.timeIntervalSince(now), spoken: true))"
        } else if let resetDate, blocked {
            spokenReset = "Reset at \(ProfileUsageCopy.localTime(resetDate, timeZone: timeZone)); no reading since"
        } else {
            spokenReset = reset
        }
        spokenName = name == "Usage window" ? name : "\(name) window"
        let warning = isAtWarningThreshold ? "At or above the warning threshold" : ""
        accessibilityValue = [spokenName, spokenReading, spokenReset, source, spokenAge, warning]
            .filter { !$0.isEmpty }.joined(separator: ", ")
    }

    public func visibleMetadata(sharedSource: String?) -> [String] {
        [reset, age, source == sharedSource ? "" : inlineSource].filter { !$0.isEmpty }
    }
}

public struct ProfileUsagePresentation: Sendable, Equatable {
    public struct Bucket: Sendable, Equatable, Identifiable {
        public let id: String
        public let title: String
        public let windows: [ProfileUsageWindowPresentation]
    }

    public let label: String
    public let windows: [ProfileUsageWindowPresentation]
    public let buckets: [Bucket]
    public let status: String?
    public let sharedSource: String?
    public let notes: [String]
    public let refreshNote: String?
    public let refreshOutcome: String?
    public var detailsOutcome: String? { refreshOutcome == status ? nil : refreshOutcome }
    public let cooldownHint: String?
    public let isRefreshing: Bool
    public let offersRefresh: Bool

    public init(
        _ row: ProfileUsageRow,
        profiles: [ProfileUsageRow],
        refresh: ProfileUsageRefreshState = .init(),
        now: Date,
        actionNow: ContinuousClock.Instant = .now,
        timeZone: TimeZone = .current
    ) {
        label = row.displayLabel
        let blocked = row.ordinaryUsageAllowed == false
        let perRequest = row.billing.known == .apiKey
        let present: (ProfileUsageWindow) -> ProfileUsageWindowPresentation = {
            ProfileUsageWindowPresentation($0, blocked: blocked && ProfileUsageCopy.blocks($0),
                                           warningThreshold: row.thresholds.warn, now: now, timeZone: timeZone)
        }
        windows = perRequest ? [] : row.windows.map(present)
        buckets = perRequest ? [] : (row.buckets ?? []).map {
            Bucket(id: $0.id, title: ProfileUsageCopy.safeText($0.id, fallback: "Limit"), windows: $0.windows.map(present))
        }

        let sources = Set((windows + buckets.flatMap(\.windows)).map(\.source))
        sharedSource = sources.count == 1 ? sources.first : nil
        isRefreshing = refresh.isPending
        let newestReading = zip(row.windows, windows).compactMap {
            $1.fraction == nil ? nil : $0.observationDate
        }.max()
        refreshOutcome = refresh.result.map {
            ProfileUsageCopy.outcome($0, row: row, now: now, newestReading: newestReading)
        }

        let accountChange = row.accountChangedAt.map { changed in
            let date = Date(timeIntervalSince1970: changed / 1_000)
            return "Usage cleared because the account changed at \(ProfileUsageCopy.localTime(date, timeZone: timeZone))"
        }
        let hasReading = windows.contains { $0.fraction != nil }
        status = Self.status(
            blocked: blocked && (perRequest || !row.windows.contains(where: ProfileUsageCopy.blocks)),
            perRequest: perRequest, outcome: refreshOutcome, accountChange: hasReading ? nil : accountChange,
            billing: row.billing.known, hasWindows: !row.windows.isEmpty
        )

        var notes: [String] = []
        if let accountChange, status != accountChange { notes.append(accountChange) }
        if let plan = row.plan, !plan.isEmpty {
            notes.append("Codex plan: \(ProfileUsageCopy.safeText(plan, fallback: "unknown"))")
        }
        if row.planDeclared?.known == .subscription {
            notes.append("Declared: individual subscription")
        }
        for sameID in row.sameAccountAs ?? [] {
            if let other = profiles.first(where: { $0.id == sameID }) {
                notes.append("Same account as \(other.displayLabel)")
            }
        }
        if row.sameAccount == false {
            notes.append("Not the same account as any other profile")
        }
        if !perRequest {
            notes.append("Warning at \(row.thresholds.warn)%, offer at \(row.thresholds.offer)%")
        }
        self.notes = notes

        offersRefresh = row.offersRefresh
        refreshNote = offersRefresh ? ProfileUsageCopy.sources[row.refreshSource?.name ?? ""]?.refresh : nil
        cooldownHint = !refresh.isPending && refresh.availableAt.map { $0 > actionNow } == true
            ? "Refresh available after 30 seconds" : nil
    }

    static func status(blocked: Bool, perRequest: Bool, outcome: String?, accountChange: String?,
                       billing: ProfileUsageBilling?, hasWindows: Bool) -> String? {
        if blocked { return "Blocked by Codex" }
        if perRequest { return "Billed per request; there is nothing to refresh" }
        if let outcome { return outcome }
        if let accountChange { return accountChange }
        if hasWindows { return nil }
        return billing == .unreported ? "Usage is not reported for this profile"
            : "Usage unknown. A running session may report usage."
    }

}

/// Compact one-line usage brief for the new-session form's Profile row and Profile picker.
public struct ProfileUsageBrief: Sendable, Equatable {
    public let summary: String
    public let pickerDetail: String
    public let checkedAge: String
    public let fraction: Double?
    public let isAtWarningThreshold: Bool

    public init?(row: ProfileUsageRow, harness: String, now: Date, timeZone: TimeZone = .current) {
        guard row.billing.known != .apiKey else { return nil }
        guard let window = row.windows.first(where: { candidate in
            candidate.source.name.map { WireGuards.same($0, harness) } == true
                && candidate.usedPercent != nil
                && (candidate.resetDate.map { $0 > now } ?? true)
        }), let used = window.usedPercent, (0...100).contains(used) else {
            return nil
        }
        let rounded = Int(used)
        let percentText = rounded == 0 && used > 0 ? "Under 1%" : "\(rounded)%"
        switch window.lengthMinutes {
        case 300: summary = "\(percentText) of the 5-hour limit used"
        case 10_080: summary = "\(percentText) of the weekly limit used"
        case let minutes? where minutes > 0: summary = "\(percentText) of the \(minutes)-minute limit used"
        default: summary = "\(percentText) used"
        }
        if let resetDate = window.resetDate {
            let reset = ProfileUsageCopy.resetTime(resetDate, now: now, timeZone: timeZone)
            pickerDetail = "\(summary) · resets \(reset.text)"
        } else {
            pickerDetail = summary
        }
        checkedAge = "Checked \(ProfileUsageCopy.ago(now.timeIntervalSince(window.observationDate)))"
        fraction = used / 100
        isAtWarningThreshold = rounded >= row.thresholds.warn
    }
}

enum ProfileUsageCopy {
    static let sources: [String: (full: String, short: String, refresh: String, noSession: String, blocks: Bool)] = [
        "claude": ("Reported by Claude Code's status line", "Claude Code status line",
                   "Claude Code reports usage only when a session on this profile runs; this shows its latest report.",
                   "No running session on this profile", false),
        "codex": ("Reported by Codex", "Codex", "Codex refreshes through a running session on this profile.",
                  "No running Codex session on this profile", true),
    ]

    static func blocks(_ window: ProfileUsageWindow) -> Bool {
        sources[window.source.name ?? ""]?.blocks == true
    }

    static func safeText(_ text: String, fallback: String) -> String {
        let escaped = HubText.oneLine(text, limit: 128)
        return ProfileLabelPrivacy.isEmailShaped(escaped) ? fallback : escaped
    }

    static func localTime(_ date: Date, timeZone: TimeZone) -> String {
        var style = Date.FormatStyle(date: .abbreviated, time: .shortened)
        style.timeZone = timeZone
        return date.formatted(style)
    }

    static func resetTime(_ date: Date, now: Date, timeZone: TimeZone)
        -> (text: String, preposition: String, today: Bool) {
        var calendar = Calendar.current
        calendar.timeZone = timeZone
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now),
                                           to: calendar.startOfDay(for: date)).day ?? 0
        var time = Date.FormatStyle().hour().minute()
        time.timeZone = timeZone
        if days == 0 { return (date.formatted(time), "at", true) }
        if (-6...6).contains(days) {
            var weekday = Date.FormatStyle().weekday(.abbreviated)
            weekday.timeZone = timeZone
            return ("\(date.formatted(weekday)) \(date.formatted(time))", "at", false)
        }
        var day = Date.FormatStyle(date: .abbreviated, time: .omitted)
        day.timeZone = timeZone
        return (date.formatted(day), "on", false)
    }

    static func ago(_ interval: TimeInterval, spoken: Bool = false) -> String {
        interval < 60 ? "just now" : "\(age(interval, spoken: spoken)) ago"
    }

    static func until(_ interval: TimeInterval, spoken: Bool = false) -> String {
        if interval < 1 { return "now" }
        if interval < 60 { return spoken ? "in under 1 minute" : "in under 1 min" }
        return "in \(age(interval, spoken: spoken))"
    }

    static func age(_ interval: TimeInterval, spoken: Bool = false) -> String {
        let seconds = max(0, floor(interval))
        let (divisor, shortUnit, spokenUnit): (Double, String, String)
        switch seconds {
        case ..<60: (divisor, shortUnit, spokenUnit) = (1, "s", "second")
        case ..<3_600: (divisor, shortUnit, spokenUnit) = (60, "min", "minute")
        case ..<86_400: (divisor, shortUnit, spokenUnit) = (3_600, "hr", "hour")
        default: (divisor, shortUnit, spokenUnit) = (86_400, "day", "day")
        }
        let value = floor(seconds / divisor)
        let unit = spoken || divisor == 86_400 ? spokenUnit + (value == 1 ? "" : "s") : shortUnit
        return "\(value.formatted(.number.grouping(.never).precision(.fractionLength(0)))) \(unit)"
    }

    static func outcome(_ result: ProfileUsageRefreshResult, row: ProfileUsageRow, now: Date,
                        newestReading: Date?) -> String {
        let interval = newestReading.map { now.timeIntervalSince($0) } ?? 0
        let readingAge = interval >= 60 ? "; the numbers are from \(ago(interval))" : ""
        switch result {
        case .failed(.timedOut): return "The machine did not answer in time\(readingAge)"
        case .failed: return "Could not refresh\(readingAge)"
        case .reported(let name):
            switch name.known {
            case .refreshed: return "Refreshed"
            case .reread: return "Showing Claude Code's latest report"
            case .tooSoon:
                if let date = row.refreshDate {
                    return "Refreshed \(ago(now.timeIntervalSince(date))); try again later"
                }
                return "Refresh already requested; try again later"
            case .noLiveSession:
                let message = sources[row.refreshSource?.name ?? ""]?.noSession ?? "No running session on this profile"
                return "\(message)\(readingAge)"
            case .notApplicable: return "There is nothing to refresh for this profile"
            case .timeout: return "Codex did not answer in time\(readingAge)"
            case .error, nil: return "Could not refresh\(readingAge)"
            }
        }
    }
}
