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
        let resetText = resetDate.map { ProfileUsageCopy.resetTime($0, now: now, timeZone: timeZone) }
        if blocked {
            reading = "Blocked by Codex"
            spokenReading = reading
            fraction = nil
        } else if expired, let resetDate, let resetText {
            reading = "Reset at \(resetText); no reading since"
            spokenReading = "Reset at \(ProfileUsageCopy.localTime(resetDate, timeZone: timeZone)); no reading since"
            fraction = nil
        } else if let used = window.usedPercent, (0...100).contains(used) {
            let rounded = Int(used.rounded())
            reading = "\(rounded)% used"
            spokenReading = "\(rounded) percent used"
            fraction = used / 100
        } else {
            reading = "Usage unknown"
            spokenReading = reading
            fraction = nil
        }

        isAtWarningThreshold = fraction != nil && warningThreshold.map {
            (window.usedPercent ?? 0) >= Double($0)
        } == true

        switch (resetDate, resetText) {
        case let (_?, text?) where expired:
            reset = blocked ? "Reset at \(text); no reading since" : ""
        case let (date?, text?):
            reset = ProfileUsageCopy.isToday(date, now: now, timeZone: timeZone)
                ? "Resets \(text), in \(ProfileUsageCopy.age(date.timeIntervalSince(now)))"
                : "Resets \(text)"
        default:
            reset = "Reset time unknown"
        }

        switch window.source.known {
        case .claude:
            source = "Reported by Claude Code's status line"
            inlineSource = "Claude Code status line"
        case .codex:
            source = "Reported by Codex"
            inlineSource = "Codex"
        case nil:
            source = "Source unknown"
            inlineSource = source
        }

        let elapsed = now.timeIntervalSince(window.observationDate)
        age = "\(ProfileUsageCopy.age(elapsed)) ago"
        let spokenAge = "\(ProfileUsageCopy.age(elapsed, spoken: true)) ago"
        let spokenReset: String
        if let resetDate, !expired {
            let time = ProfileUsageCopy.localTime(resetDate, timeZone: timeZone)
            spokenReset = "Resets \(time), in \(ProfileUsageCopy.age(resetDate.timeIntervalSince(now), spoken: true))"
        } else if let resetDate, blocked {
            spokenReset = "Reset at \(ProfileUsageCopy.localTime(resetDate, timeZone: timeZone)); no reading since"
        } else {
            spokenReset = reset
        }
        let spokenName = name == "Usage window" ? name : "\(name) window"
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
    public let cooldownHint: String?
    public let isRefreshing: Bool
    public let offersRefresh: Bool

    public init(
        _ row: ProfileUsageRow,
        profiles: [ProfileUsageRow],
        refresh: ProfileUsageRefreshState = .init(),
        now: Date,
        actionNow: Date? = nil,
        timeZone: TimeZone = .current
    ) {
        label = row.displayLabel
        let blocked = row.ordinaryUsageAllowed == false
        let perRequest = row.billing.known == .apiKey
        let present: (ProfileUsageWindow) -> ProfileUsageWindowPresentation = {
            ProfileUsageWindowPresentation($0, blocked: blocked, warningThreshold: row.thresholds.warn,
                                           now: now, timeZone: timeZone)
        }
        windows = perRequest ? [] : row.windows.map(present)
        buckets = perRequest ? [] : (row.buckets ?? []).map {
            Bucket(id: $0.id, title: ProfileUsageCopy.safeText($0.id, fallback: "Limit"), windows: $0.windows.map(present))
        }

        let sources = Set((windows + buckets.flatMap(\.windows)).map(\.source))
        sharedSource = sources.count == 1 ? sources.first : nil
        isRefreshing = refresh.isPending
        refreshOutcome = refresh.result.map { ProfileUsageCopy.outcome($0, row: row, now: now) }

        let accountChange = row.accountChangedAt.map { changed in
            let date = Date(timeIntervalSince1970: changed / 1_000)
            return "Usage cleared because the account changed at \(ProfileUsageCopy.localTime(date, timeZone: timeZone))"
        }
        let hasReading = !perRequest && row.allWindows.contains {
            $0.usedPercent.map { (0...100).contains($0) } ?? false
        }
        if let refreshOutcome {
            status = refreshOutcome
        } else if let accountChange, !hasReading {
            status = accountChange
        } else if perRequest {
            status = "Billed per request; there is nothing to refresh"
        } else if blocked && row.allWindows.isEmpty {
            status = "Blocked by Codex"
        } else if row.billing.known == .unreported
                    || (row.allWindows.isEmpty && row.planDeclared?.known == .subscription && row.refreshSource?.known == nil) {
            status = "Usage is not reported for this profile"
        } else if row.allWindows.isEmpty {
            status = "Usage unknown. A running session may report usage."
        } else {
            status = nil
        }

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
        if row.planDeclared?.known == .subscription || row.refreshSource?.known == .claude
            || row.windows.contains(where: { $0.source.known == .claude }) {
            notes.append("Same account: cannot tell for Claude Code")
        }
        if !perRequest {
            notes.append("Warning at \(row.thresholds.warn)%, offer at \(row.thresholds.offer)%")
        }
        self.notes = notes

        offersRefresh = row.offersRefresh
        switch offersRefresh ? row.refreshSource?.known : nil {
        case .claude:
            refreshNote = "Claude Code reports usage only when a session on this profile runs; this shows its latest report."
        case .codex:
            refreshNote = "Codex refreshes through a running session on this profile."
        case nil:
            refreshNote = nil
        }
        cooldownHint = !refresh.isPending && refresh.availableAt.map { $0 > (actionNow ?? now) } == true
            ? "Refresh available after 30 seconds" : nil
    }
}

private enum ProfileUsageCopy {
    static func safeText(_ text: String, fallback: String) -> String {
        let escaped = HubText.oneLine(text, limit: 128)
        return ProfileLabelPrivacy.isEmailShaped(escaped) ? fallback : escaped
    }

    static func localTime(_ date: Date, timeZone: TimeZone) -> String {
        var style = Date.FormatStyle(date: .abbreviated, time: .shortened)
        style.timeZone = timeZone
        return date.formatted(style)
    }

    static func isToday(_ date: Date, now: Date, timeZone: TimeZone) -> Bool {
        calendar(timeZone).isDate(date, inSameDayAs: now)
    }

    static func resetTime(_ date: Date, now: Date, timeZone: TimeZone) -> String {
        let calendar = calendar(timeZone)
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now),
                                           to: calendar.startOfDay(for: date)).day ?? 0
        var time = Date.FormatStyle().hour().minute()
        time.timeZone = timeZone
        if days == 0 { return date.formatted(time) }
        if (1..<7).contains(abs(days)) {
            var weekday = Date.FormatStyle().weekday(.abbreviated)
            weekday.timeZone = timeZone
            return "\(date.formatted(weekday)) \(date.formatted(time))"
        }
        var day = Date.FormatStyle(date: .abbreviated, time: .omitted)
        day.timeZone = timeZone
        return date.formatted(day)
    }

    private static func calendar(_ timeZone: TimeZone) -> Calendar {
        var calendar = Calendar.current
        calendar.timeZone = timeZone
        return calendar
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

    static func outcome(_ result: ProfileUsageRefreshResult, row: ProfileUsageRow, now: Date) -> String {
        let newest = row.allWindows.map(\.observationDate).max()
        let readingAge = newest.map { "; the numbers are from \(age(now.timeIntervalSince($0))) ago" } ?? ""
        switch result {
        case .failed(.timedOut): return "The machine did not answer in time\(readingAge)"
        case .failed: return "Could not refresh\(readingAge)"
        case .reported(let name):
            switch name.known {
            case .refreshed: return "Refreshed"
            case .reread: return "Showing Claude Code's latest report"
            case .tooSoon:
                if let date = row.refreshDate {
                    return "Refreshed \(age(now.timeIntervalSince(date))) ago; try again later"
                }
                return "Refresh already requested; try again later"
            case .noLiveSession:
                if row.refreshSource?.known == .claude { return "No running session on this profile\(readingAge)" }
                return "No running Codex session on this profile\(readingAge)"
            case .notApplicable: return "There is nothing to refresh for this profile"
            case .timeout: return "Codex did not answer in time\(readingAge)"
            case .error, nil: return "Could not refresh\(readingAge)"
            }
        }
    }
}
