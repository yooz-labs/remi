import Foundation

// Usage where a person works (#1790, ADR 0051 A7 and A9): the marker and the wait of a session, and
// the Inbox notice. All three follow from the numbers and the clock of the machine.

/// What a session says about usage: its own wait for a reset, or else the largest window near the limit
/// that its profile has with its own agent.
public struct SessionUsageSignal: Sendable, Equatable {
    public let text: String
    /// Part of the session's own accessibility label.
    public let accessibilityLabel: String
    public let isWait: Bool

    init(wait: ProfileLimitWait, now: Date, timeZone: TimeZone = .current) {
        let time = wait.continuesAt.map {
            ProfileUsageCopy.resetTime(Date(timeIntervalSince1970: $0 / 1_000), now: now, timeZone: timeZone)
        }
        text = "Waiting for the usage reset"
            + (time.map { "; Claude Code continues \($0.preposition) \($0.text)" } ?? "")
        accessibilityLabel = text
        isWait = true
    }

    init(_ near: ProfileUsageNearLimit) {
        text = "\(near.window.name) \(near.percent)%"
        accessibilityLabel = "\(near.window.spokenName), \(near.percent) percent used, \(near.window.source), \(near.window.spokenAge)"
        isWait = false
    }
}

/// A current window of a profile, at or above the profile's warning threshold.
struct ProfileUsageNearLimit: Sendable, Equatable {
    let window: ProfileUsageWindowPresentation
    /// The agent that the machine ascribes the window to, as sent.
    let source: String?
    let percent: Int
    /// Unix seconds on the machine's clock.
    let resetsAt: Double

    /// The largest first. Current: the machine reported a percentage, and a reset that is still ahead of
    /// `now`. The other limits of Codex do not count, because nobody documents what they mean.
    static func windows(of row: ProfileUsageRow, now: Date, timeZone: TimeZone = .current) -> [Self] {
        guard row.billing.known != .apiKey else { return [] }
        return row.windows.compactMap { window -> (used: Double, near: Self)? in
            guard let used = window.usedPercent, let resetsAt = window.resetsAt,
                  resetsAt > now.timeIntervalSince1970 else { return nil }
            let shown = ProfileUsageWindowPresentation(window, blocked: false, warningThreshold: row.thresholds.warn,
                                                       now: now, timeZone: timeZone)
            guard shown.isAtWarningThreshold else { return nil }
            return (used, Self(window: shown, source: window.source.name, percent: Int(used), resetsAt: resetsAt))
        }
        .sorted { ($1.used, $0.near.window.id) < ($0.used, $1.near.window.id) }
        .map(\.near)
    }
}

/// One quiet Inbox row for a profile near its limit. It asks for nothing and counts nowhere.
public struct ProfileUsageNotice: Sendable, Equatable, Identifiable {
    public let machineID: String
    public let profileID: String
    public let text: String
    let key: String
    let resetsAt: Double

    public var id: String { key }
}

extension MachineStore {
    /// The wait or the marker of a session, on the machine's clock.
    public func sessionUsageSignal(machineID: String, session: DiscoverableSession) -> SessionUsageSignal? {
        let now = usageSignalNow(machineID: machineID)
        if let wait = session.limitWait { return SessionUsageSignal(wait: wait, now: now) }
        guard let harness = session.harness, let machine = machine(withIdentifier: machineID),
              sessionProfilesCapable(machine) else { return nil }
        let key = MachineSessionKey(machineID: machine.id, sessionID: session.sessionId)
        let profileID = sessionProfileRecords[key]?.profile?.id ?? AccountProfileID.builtInDefault
        // One profile can hold the limits of two agents. Those of the other agent say nothing about this session.
        return lastKnownProfileUsage(machineID: machineID).first { $0.id == profileID }
            .flatMap { row in
                ProfileUsageNearLimit.windows(of: row, now: now).first { near in
                    near.source.map { WireGuards.same(harness, $0) } == true
                }
            }.map(SessionUsageSignal.init)
    }

    /// Only a session list carries the wait, and the machine sends none when the wait ends. A session that
    /// waits and changes its status may have gone on, so the list is asked for again.
    func recheckLimitWait(sessionID: String, status: String, machineIndex index: Int, on endpoint: MachineEndpoint) {
        guard let session = machines[index].sessions.first(where: { $0.sessionId == sessionID }), session.limitWait != nil,
              machines[index].activityStatus(for: session) != status else { return }
        requestSessions(from: endpoint)
    }

    /// The profiles near their limit that this device did not dismiss for the current period.
    public var profileUsageNotices: [ProfileUsageNotice] {
        machines.flatMap { machine in
            nearLimits(of: machine).compactMap { row, windows in
                guard let near = windows.first else { return nil }
                let key = [machine.durableMachinePublicKey ?? machine.id, row.id, near.window.id]
                    .joined(separator: "|")
                guard near.resetsAt > dismissedUsageNotices[key] ?? 0 else { return nil }
                let name = HubText.oneLine(machine.displayName, limit: 80)
                let window = near.window.spokenName.prefix(1).lowercased() + near.window.spokenName.dropFirst()
                return ProfileUsageNotice(machineID: machine.id, profileID: row.id,
                    text: "\(row.displayLabel) on \(name): \(window) \(near.percent)% used", key: key, resetsAt: near.resetsAt)
            }
        }
    }

    /// Hides the notice on this device until its window has a later reset.
    public func dismissUsageNotice(_ notice: ProfileUsageNotice) {
        let now = usageSignalNow(machineID: notice.machineID).timeIntervalSince1970
        dismissedUsageNotices = dismissedUsageNotices.filter { $0.value > now }
        dismissedUsageNotices[notice.key] = notice.resetsAt
        usageNoticeDefaults?.set(dismissedUsageNotices, forKey: Self.dismissedUsageNoticesKey)
    }

    static let dismissedUsageNoticesKey = "remi.native.dismissed-usage-notices"

    /// Call once at the start of the app.
    public func restoreDismissedUsageNotices(from defaults: UserDefaults) {
        usageNoticeDefaults = defaults
        dismissedUsageNotices = defaults.dictionary(forKey: Self.dismissedUsageNoticesKey) as? [String: Double] ?? [:]
    }

    func forgetUsageNotices(of machineKey: String) {
        let kept = dismissedUsageNotices.filter { !$0.key.hasPrefix(machineKey + "|") }
        guard kept.count != dismissedUsageNotices.count else { return }
        dismissedUsageNotices = kept
        usageNoticeDefaults?.set(kept, forKey: Self.dismissedUsageNoticesKey)
    }

    /// When the first marker or notice that shows now comes to its reset, on this device's clock; nil
    /// while none shows.
    public var nextUsageSignalReset: Date? {
        machines.flatMap { machine in
            nearLimits(of: machine).flatMap(\.windows).map {
                Date(timeIntervalSince1970: $0.resetsAt - profileUsageClockOffset(machineID: machine.id))
            }
        }.min()
    }

    public func tickUsageSignals() { usageSignalTick += 1 }

    private func usageSignalNow(machineID: String) -> Date {
        _ = usageSignalTick
        return profileUsageHubTime(machineID: machineID, deviceNow: profileUsageNow())
    }

    private func nearLimits(of machine: MachineState) -> [(row: ProfileUsageRow, windows: [ProfileUsageNearLimit])] {
        let now = usageSignalNow(machineID: machine.id)
        return lastKnownProfileUsage(machineID: machine.id).map { ($0, ProfileUsageNearLimit.windows(of: $0, now: now)) }
    }
}
