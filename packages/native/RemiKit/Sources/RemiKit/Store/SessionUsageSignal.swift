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

    /// `continuesAt` in Unix seconds, and only when it is known.
    init(waitUntil continuesAt: Double?, now: Date, timeZone: TimeZone = .current) {
        let time = continuesAt.map {
            ProfileUsageCopy.resetTime(Date(timeIntervalSince1970: $0), now: now, timeZone: timeZone)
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
    let machineKey: String
    let key: String
    let resetsAt: Double

    public var id: String { key }
}

extension MachineStore {
    /// The wait or the marker of a session, on the machine's clock. Both need evidence of now: the session
    /// is in a list that came after its route's latest hello, and the usage came over this connection.
    public func sessionUsageSignal(machineID: String, session: DiscoverableSession) -> SessionUsageSignal? {
        guard let machine = machine(withIdentifier: machineID),
              let listed = sessionProfileRecords[MachineSessionKey(machineID: machine.id, sessionID: session.sessionId)],
              listed.source == .census, let connection = connectionGenerations[listed.origin],
              listedSinceHello[listed.origin] == connection else { return nil }
        let now = usageSignalNow(machineID: machine.id)
        var usage: ProfileUsageRow?
        if sessionProfilesCapable(machine), profileUsageIsCurrent(machineID: machine.id) {
            let profileID = listed.profile?.id ?? AccountProfileID.builtInDefault
            usage = lastKnownProfileUsage(machineID: machine.id).first { $0.id == profileID }
        }
        // One profile can hold the limits of two agents. Those of the other agent say nothing about this session.
        func isOwn(_ reportedFor: String?) -> Bool {
            guard let reportedFor, let own = session.harness else { return false }
            return WireGuards.same(own, reportedFor)
        }
        if let wait = session.limitWait {
            let usedUp = (usage?.windows ?? []).filter { isOwn($0.source.name) && $0.usedPercent ?? 0 >= 100 }
            // It goes on when the last of them resets.
            let known = wait.continuesAt.map { $0 / 1_000 } ?? usedUp.compactMap(\.resetsAt).max()
            return SessionUsageSignal(waitUntil: known.flatMap { $0 > now.timeIntervalSince1970 ? $0 : nil }, now: now)
        }
        return usage.flatMap { ProfileUsageNearLimit.windows(of: $0, now: now).first { isOwn($0.source) } }
            .map(SessionUsageSignal.init)
    }

    // Only a session list carries the wait, and the machine sends none when a wait begins or ends. So a
    // session that changes its status makes its route's list worth asking for again.

    func noteStatusForWaits(_ status: String, sessionID: String, machineIndex index: Int, on endpoint: MachineEndpoint) {
        guard let session = machines[index].sessions.first(where: { $0.sessionId == sessionID }),
              machines[index].activityStatus(for: session) != status else { return }
        sessionsToRecheck[endpoint, default: []].insert(MachineSessionKey(machineID: machines[index].id, sessionID: sessionID))
        recheckSessionLists()
    }

    func finishSessionListRequest(_ requestID: String, on endpoint: MachineEndpoint) {
        guard openSessionLists[endpoint]?.requestID == requestID else { return }
        openSessionLists[endpoint] = nil
        recheckSessionLists()
    }

    /// At most one open request for each route, for a session that is on the screen or while a list is.
    private func recheckSessionLists() {
        let surfaces = Array(usageSurfaces.values)
        for (endpoint, keys) in sessionsToRecheck {
            guard openSessionLists[endpoint].map({ $0.generation != connectionGenerations[endpoint] }) ?? true,
                  keys.contains(where: { key in
                      surfaces.contains { $0 == nil || $0 == key } && supportsProfileUsage(machineID: key.machineID)
                  }) else { continue }
            requestSessions(from: endpoint)
        }
    }

    /// A list of sessions (nil) or one session came on the screen as `id`.
    public func showUsageSurface(_ id: UUID, session: MachineSessionKey?) {
        usageSurfaces[id] = .some(session)
        recheckSessionLists()
    }

    public func hideUsageSurface(_ id: UUID) { usageSurfaces.removeValue(forKey: id) }

    /// The profiles near their limit that this device did not dismiss for the current period.
    public var profileUsageNotices: [ProfileUsageNotice] {
        machines.flatMap { machine in
            nearLimits(of: machine).compactMap { row, windows in
                guard let near = windows.first else { return nil }
                let machineKey = machine.durableMachinePublicKey ?? machine.id
                let key = [machineKey, row.id, near.window.id].joined(separator: "|")
                guard near.resetsAt > dismissedUsageNotices[key] ?? 0 else { return nil }
                let name = HubText.oneLine(machine.displayName, limit: 80)
                let window = near.window.spokenName.prefix(1).lowercased() + near.window.spokenName.dropFirst()
                return ProfileUsageNotice(machineID: machine.id, profileID: row.id,
                    text: "\(row.displayLabel) on \(name): \(window) \(near.percent)% used", machineKey: machineKey, key: key, resetsAt: near.resetsAt)
            }
        }
    }

    /// Hides the notice on this device until its window has a later reset.
    public func dismissUsageNotice(_ notice: ProfileUsageNotice) {
        // Each machine has its own clock, so only its own notices can be over.
        let now = usageSignalNow(machineID: notice.machineID).timeIntervalSince1970
        dismissedUsageNotices = dismissedUsageNotices.filter {
            !$0.key.hasPrefix(notice.machineKey + "|") || $0.value > now
        }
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
