import Foundation
import Testing
@testable import RemiKit

struct ProfileUsageTests {
    static let now = Date(timeIntervalSince1970: 1_767_225_660)
    static let zone = TimeZone(secondsFromGMT: 0)!

    static func fixtureRows(_ name: String = "profile_usage_response") throws -> [ProfileUsageRow] {
        try JSONDecoder().decode(ProfileUsageResponseMessage.self, from: FixtureConformanceTests.fixture(name)).profiles
    }

    static func window(_ edits: [String: Any] = [:]) throws -> ProfileUsageWindow {
        var object: [String: Any] = [
            "id": "\(edits["source"] as? String ?? "codex"):test", "source": "codex", "lengthMinutes": 10_080, "usedPercent": 10,
            "observedAt": (now.timeIntervalSince1970 - 240) * 1_000,
            "resetsAt": now.timeIntervalSince1970 + 900,
        ]
        object.merge(edits) { _, value in value }
        return try JSONDecoder().decode(ProfileUsageWindow.self, from: JSONSerialization.data(withJSONObject: object))
    }

    static func row(_ edits: [String: Any] = [:], fixture: String = "profile_usage_response") throws -> ProfileUsageRow {
        let data = try FixtureConformanceTests.fixture(fixture)
        let object = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rows = try #require(object["profiles"] as? [[String: Any]])
        var work = try #require(rows.first)
        work.merge(edits) { _, value in value }
        return try JSONDecoder().decode(ProfileUsageRow.self, from: JSONSerialization.data(withJSONObject: work))
    }

    @Test func everyFixtureDecodesAndEveryNumberHasProvenance() throws {
        let names = try FileManager.default.contentsOfDirectory(atPath: FixtureConformanceTests.fixtures.path)
            .filter { $0.hasPrefix("profile_usage_") && $0.hasSuffix(".json") }
            .map { String($0.dropLast(5)) }
        #expect(names.count >= 11)
        for name in names {
            let data = try FixtureConformanceTests.fixture(name)
            let rows: [ProfileUsageRow]
            if name.hasPrefix("profile_usage_response") {
                rows = try JSONDecoder().decode(ProfileUsageResponseMessage.self, from: data).profiles
            } else if name == "profile_usage_update" {
                rows = try JSONDecoder().decode(ProfileUsageUpdateMessage.self, from: data).profiles
            } else {
                let request = try JSONDecoder().decode(ProfileUsageRequestMessage.self, from: data)
                #expect(request.type == name)
                let encoded = try JSONEncoder().encode(ProfileUsageRequestMessage(profileID: request.profileId, now: Self.now))
                let generated = try JSONDecoder().decode(ProfileUsageRequestMessage.self, from: encoded)
                #expect(generated.type == name && generated.profileId == request.profileId)
                continue
            }
            for row in rows {
                let usage = ProfileUsagePresentation(row, profiles: rows, now: Self.now, timeZone: Self.zone)
                let windows = usage.windows + usage.buckets.flatMap(\.windows)
                for window in windows {
                    let metadata = window.visibleMetadata(sharedSource: usage.sharedSource)
                    #expect(metadata.contains(window.inlineSource) || usage.sharedSource == window.source)
                    #expect(metadata.contains(window.age))
                    #expect(window.age == "just now" || window.age.hasSuffix(" ago"))
                    let reset = window.reset.isEmpty ? window.reading : window.reset
                    #expect(reset.hasPrefix("Resets ") || reset.hasPrefix("Reset at ") || reset.hasPrefix("Reset on ") || reset == "Reset time unknown")
                    #expect(window.accessibilityValue.contains(window.source))
                    #expect(window.accessibilityValue.contains("ago") || window.accessibilityValue.contains("just now"))
                    #expect(window.accessibilityValue.contains("Reset"))
                    if window.fraction != nil { #expect(window.accessibilityValue.contains("percent used")) }
                }
            }
        }
    }


    @Test func unknownWireNamesAndFieldsHaveNeutralCopy() throws {
        let window = try Self.window(["source": "future-source", "anotherField": true])
        let reading = ProfileUsageWindowPresentation(window, blocked: false, now: Self.now)
        #expect(reading.source == "Source unknown")
        let data = try FixtureConformanceTests.edited("profile_usage_response_error", [
            "refresh": ["id": "work", "outcome": "future-outcome", "anotherField": 1],
            "anotherField": true,
        ])
        let response = try JSONDecoder().decode(ProfileUsageResponseMessage.self, from: data)
        let outcome = try #require(response.refresh?.outcome)
        #expect(outcome.known == nil)
        var refresh = ProfileUsageRefreshState()
        refresh.result = .reported(outcome)
        let usage = ProfileUsagePresentation(try #require(response.profiles.first), profiles: response.profiles,
                                             refresh: refresh, now: Self.now)
        #expect(usage.refreshOutcome?.hasPrefix("Could not refresh") == true)
    }

    enum WindowState: CaseIterable {
        case past, future, noReset, noPercent, blocked
    }

    @Test(arguments: WindowState.allCases) func windowStates(_ state: WindowState) throws {
        var edits: [String: Any] = [:]
        switch state {
        case .past: edits["resetsAt"] = Self.now.timeIntervalSince1970 - 1
        case .noReset: edits["resetsAt"] = NSNull()
        case .noPercent: edits["usedPercent"] = NSNull()
        case .future, .blocked: break
        }
        let row = ProfileUsageWindowPresentation(try Self.window(edits), blocked: state == .blocked,
                                                  now: Self.now, timeZone: Self.zone)
        #expect(row.name == "Weekly")
        #expect(row.accessibilityValue.contains("Weekly window"))
        #expect(row.accessibilityValue.contains("Reported by Codex, 4 minutes ago"))
        switch state {
        case .past:
            #expect(row.reading.hasPrefix("Reset at"))
            #expect(row.reading.hasSuffix("no reading since"))
            #expect(!row.accessibilityValue.contains("percent"))
            #expect(row.fraction == nil)
        case .future, .noReset:
            #expect(row.reading == "10% used" && row.fraction == 0.1)
            #expect(row.accessibilityValue.contains("10 percent used"))
            #expect(state == .future ? row.reset.contains("in 15 min") : row.reset == "Reset time unknown")
        case .noPercent:
            #expect(row.reading == "Usage unknown" && row.fraction == nil)
        case .blocked:
            #expect(row.reading == "Blocked by Codex" && row.fraction == nil)
        }
    }

    enum ProfileState: CaseIterable {
        case apiKey, unreported, noWindows, accountChanged
    }

    @Test(arguments: ProfileState.allCases) func profileStates(_ state: ProfileState) throws {
        let edits: [String: Any] = switch state {
        case .apiKey: ["billing": "api_key", "refreshSource": "codex", "ordinaryUsageAllowed": NSNull()]
        case .unreported: ["billing": "unreported", "refreshSource": "codex", "windows": [], "buckets": [],
                           "ordinaryUsageAllowed": NSNull(), "accountChangedAt": NSNull()]
        case .noWindows: ["refreshSource": NSNull(), "windows": [], "buckets": [],
                          "ordinaryUsageAllowed": NSNull(), "accountChangedAt": NSNull()]
        case .accountChanged: ["accountChangedAt": Self.now.timeIntervalSince1970 * 1_000]
        }
        let row = try Self.row(edits)
        let usage = ProfileUsagePresentation(row, profiles: try Self.fixtureRows(), now: Self.now, timeZone: Self.zone)
        switch state {
        case .apiKey:
            #expect(usage.status == "Billed per request; there is nothing to refresh")
            #expect(usage.windows.isEmpty && !usage.offersRefresh)
            #expect(!usage.notes.contains { $0.hasPrefix("Warning at") })
        case .unreported:
            #expect(usage.status == "Usage is not reported for this profile")
            #expect(!usage.offersRefresh)
        case .noWindows:
            #expect(usage.status == "Usage unknown. A running session may report usage.")
            #expect(!usage.offersRefresh)
        case .accountChanged:
            #expect(usage.notes.contains { $0.hasPrefix("Usage cleared because the account changed at") })
            #expect(usage.notes.contains("Same account as Default sign-in"))
            #expect(!usage.notes.contains { $0.contains("cannot tell") })
            #expect(usage.status == nil)
        }
    }
    @Test func resetCopyUsesTheViewersDayAndShortUnitsAgree() throws {
        let now = Self.now
        let window = try Self.window([
            "resetsAt": now.addingTimeInterval(2 * 3_600).timeIntervalSince1970,
            "observedAt": now.addingTimeInterval(-86_400).timeIntervalSince1970 * 1_000,
        ])
        func reading(_ now: Date) -> ProfileUsageWindowPresentation {
            ProfileUsageWindowPresentation(window, blocked: false, now: now, timeZone: Self.zone)
        }
        let today = reading(now)
        #expect(today.reset.hasPrefix("Resets "))
        #expect(today.reset.hasSuffix(", in 2 hr"))
        #expect(today.age == "1 day ago")
        #expect(today.accessibilityValue.contains("1 day ago"))

        let thisWeek = reading(now.addingTimeInterval(-2 * 86_400))
        var weekdayFormat = Date.FormatStyle().weekday(.abbreviated)
        weekdayFormat.timeZone = Self.zone
        let weekday = try #require(window.resetDate).formatted(weekdayFormat)
        #expect(thisWeek.reset.contains(weekday))
        #expect(!thisWeek.reset.contains(", in "))
        let later = reading(now.addingTimeInterval(-8 * 86_400))
        #expect(!later.reset.contains(weekday))
        #expect(!later.reset.contains(":"))
    }

    @Test func onlyReportedCurrentNumbersReceiveAThresholdMark() throws {
        for (value, expected) in [(89.9, false), (90.0, true), (90.1, true)] {
            let window = try Self.window(["usedPercent": value])
            let normal = ProfileUsageWindowPresentation(window, blocked: false, warningThreshold: 90, now: Self.now)
            let blocked = ProfileUsageWindowPresentation(window, blocked: true, warningThreshold: 90, now: Self.now)
            let expired = ProfileUsageWindowPresentation(window, blocked: false, warningThreshold: 90,
                                                          now: Self.now.addingTimeInterval(86_400))
            #expect(normal.isAtWarningThreshold == expected)
            #expect(!blocked.isAtWarningThreshold && !expired.isAtWarningThreshold)
        }
    }

    @Test func sharedSourceAndStatusStayInTheirOwnPlaces() throws {
        let windows: [[String: Any]] = [
            ["id": "codex:weekly", "source": "codex", "observedAt": Self.now.timeIntervalSince1970 * 1_000,
             "usedPercent": 21],
        ]
        let row = try Self.row(["windows": windows, "buckets": [], "ordinaryUsageAllowed": true])
        let reported = ProfileUsagePresentation(row, profiles: [], now: Self.now)
        let window = try #require(reported.windows.first)
        #expect(reported.sharedSource == "Reported by Codex")
        #expect(window.visibleMetadata(sharedSource: nil) == ["Reset time unknown", "just now", "Codex"])
        #expect(!window.visibleMetadata(sharedSource: reported.sharedSource).contains(window.inlineSource))
        #expect(window.accessibilityValue.contains(window.source))

        let mixed = ProfileUsagePresentation(try Self.row(), profiles: [], now: Self.now)
        #expect(mixed.sharedSource == nil)
        #expect(mixed.windows.allSatisfy { $0.visibleMetadata(sharedSource: mixed.sharedSource).contains($0.inlineSource) })

        let changed = try Self.row(["windows": [], "buckets": [], "ordinaryUsageAllowed": true])
        let empty = ProfileUsagePresentation(changed, profiles: [], now: Self.now)
        #expect(empty.status?.hasPrefix("Usage cleared because the account") == true)
        #expect(empty.offersRefresh)
        #expect(!empty.notes.contains { $0.hasPrefix("Usage cleared") })

        var attempt = ProfileUsageRefreshState()
        attempt.result = .reported(.init(.timeout))
        attempt.availableAt = ContinuousClock.now.advanced(by: .seconds(30))
        let finished = ProfileUsagePresentation(changed, profiles: [], refresh: attempt, now: Self.now)
        #expect(finished.status == "Codex did not answer in time")
        #expect(finished.cooldownHint == "Refresh available after 30 seconds")
        #expect(finished.notes.contains { $0.hasPrefix("Usage cleared") })
    }

    @Test(arguments: [
        (-1.0, "Usage unknown", false), (101.0, "Usage unknown", false),
        (0.4, "under 1% used", false), (89.6, "89% used", false), (99.6, "99% used", true),
    ]) func boundsAndPercentText(_ percent: Double, _ text: String, _ marked: Bool) throws {
        let window = try Self.window(["usedPercent": percent])
        let reading = ProfileUsageWindowPresentation(window, blocked: false, warningThreshold: 90, now: Self.now)
        #expect(reading.reading == text)
        #expect(reading.isAtWarningThreshold == marked)
    }

    @Test func futureAndDistantResetCopy() throws {
        let future = try Self.window(["observedAt": Self.now.timeIntervalSince1970 * 1_000 + 500,
                                      "resetsAt": Self.now.timeIntervalSince1970 + 1])
        let reading = ProfileUsageWindowPresentation(future, blocked: false,
            now: Self.now.addingTimeInterval(0.5), timeZone: Self.zone)
        #expect(reading.age == "just now")
        #expect(reading.reset.hasSuffix(", now"))
        let verySoon = ProfileUsageWindowPresentation(future, blocked: false, now: Self.now, timeZone: Self.zone)
        #expect(verySoon.reset.hasSuffix(", in under 1 min"))
        #expect(verySoon.age == "just now")
        let expired = try Self.window(["resetsAt": Self.now.timeIntervalSince1970 - 8 * 86_400])
        let past = ProfileUsageWindowPresentation(expired, blocked: false, now: Self.now, timeZone: Self.zone)
        #expect(past.reading.hasPrefix("Reset on "))
    }

    struct StatusCase: Sendable {
        var blocked = false
        var billed = false
        var outcome: String?
        var changed: String?
        var billing: ProfileUsageBilling?
        var hasWindows = false
        let expected: String?
    }

    @Test(arguments: [
        StatusCase(blocked: true, billed: true, outcome: "Outcome", changed: "Changed", expected: "Blocked by Codex"),
        StatusCase(billed: true, outcome: "Outcome", changed: "Changed", expected: "Billed per request; there is nothing to refresh"),
        StatusCase(outcome: "Outcome", changed: "Changed", expected: "Outcome"),
        StatusCase(changed: "Changed", expected: "Changed"),
        StatusCase(billing: .unreported, expected: "Usage is not reported for this profile"),
        StatusCase(billing: .unreported, hasWindows: true, expected: nil),
        StatusCase(expected: "Usage unknown. A running session may report usage."),
        StatusCase(hasWindows: true, expected: nil),
    ]) func statusOrder(_ state: StatusCase) {
        let status = ProfileUsagePresentation.status(blocked: state.blocked, perRequest: state.billed,
            outcome: state.outcome, accountChange: state.changed, billing: state.billing, hasWindows: state.hasWindows)
        #expect(status == state.expected)
    }

    @Test func blockedAndHiddenWindowsKeepTheirStatus() throws {
        let mixed = ProfileUsagePresentation(try Self.row(), profiles: [], now: Self.now)
        #expect(mixed.windows.map(\.reading) == ["90% used", "Blocked by Codex"])

        var attempt = ProfileUsageRefreshState()
        attempt.result = .reported(.init(.error))
        let blocked = try Self.row(["windows": [], "buckets": []])
        let result = ProfileUsagePresentation(blocked, profiles: [], refresh: attempt, now: Self.now)
        #expect(result.status == "Blocked by Codex")
        #expect(result.detailsOutcome == "Could not refresh")

        let buckets = try Self.row(["windows": [], "ordinaryUsageAllowed": true, "accountChangedAt": NSNull()])
        let bucketOnly = ProfileUsagePresentation(buckets, profiles: [], now: Self.now)
        #expect(bucketOnly.status == "Usage unknown. A running session may report usage.")

        let expired = try Self.row(["windows": [[
            "id": "codex:expired", "source": "codex", "observedAt": Self.now.timeIntervalSince1970 * 1_000,
            "usedPercent": 20, "resetsAt": Self.now.timeIntervalSince1970 - 1,
        ]], "ordinaryUsageAllowed": true])
        #expect(ProfileUsagePresentation(expired, profiles: [], now: Self.now).status?.hasPrefix("Usage cleared") == true)
    }

    @Test(arguments: [59.0, 60.0]) func refreshAgeDescribesVisiblePercentagesOnly(_ age: Double) throws {
        let windows: [[String: Any]] = [[
            "id": "codex:weekly", "source": "codex", "usedPercent": 20,
            "observedAt": (Self.now.timeIntervalSince1970 - age) * 1_000,
        ]]
        let row = try Self.row(["windows": windows, "ordinaryUsageAllowed": false])
        var refresh = ProfileUsageRefreshState()
        refresh.result = .reported(.init(.timeout))
        let blocked = ProfileUsagePresentation(row, profiles: [], refresh: refresh, now: Self.now)
        #expect(blocked.refreshOutcome == "Codex did not answer in time")
        let allowed = try Self.row(["windows": windows, "ordinaryUsageAllowed": true])
        let outcome = ProfileUsagePresentation(allowed, profiles: [], refresh: refresh, now: Self.now).refreshOutcome
        #expect(outcome == (age < 60 ? "Codex did not answer in time" : "Codex did not answer in time; the numbers are from 1 min ago"))
    }

}
