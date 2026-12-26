import Foundation
import Testing
@testable import RemiKit

struct ProfileUsageCodecTests {
    @Test func boundedDecodingDropsMalformedAndDuplicateEntries() throws {
        let data = try FixtureConformanceTests.fixture("profile_usage_response")
        let root = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rows = try #require(root["profiles"] as? [[String: Any]])
        var work = try #require(rows.first)
        let golden = try #require(work["windows"] as? [[String: Any]])
        let usable = try #require(golden.first)
        work["windows"] = [usable, usable, ["id": String(repeating: "x", count: 200)],
                           ["id": "codex:bad", "source": "codex"]]
        let bucket: [String: Any] = ["id": "tool-1", "windows": [usable]]
        work["buckets"] = [bucket, bucket, ["id": "mail@example.invalid", "windows": [usable]]]
        work["plan"] = "mail@example.invalid"
        work["sameAccountAs"] = ["work", "default", "default", "mail@example.invalid"]
        var emailLabel = work
        emailLabel["label"] = "mail@example.invalid"
        emailLabel["id"] = "mail"
        var whitespaceLabel = work
        whitespaceLabel["id"] = "team"
        whitespaceLabel["label"] = "Work\tTeam\nEast"
        var emailID = work
        emailID["id"] = "mail@example.invalid"
        var badThresholds = work
        badThresholds["id"] = "invalid"
        badThresholds["thresholds"] = ["warn": 49, "offer": 100]
        let altered = try FixtureConformanceTests.edited("profile_usage_response", [
            "profiles": [emailLabel, whitespaceLabel, emailID, badThresholds, work, work],
        ])
        guard case .profileUsageResponse(let response) = RemiInboundEvent.decodeProfileUsage(
            type: "profile_usage_response", from: altered
        ) else { throw CocoaError(.coderReadCorrupt) }
        #expect(response.profiles.map(\.id) == ["mail", "team", "work"])
        #expect(response.profiles[0].displayLabel == "mail")
        #expect(response.profiles[1].displayLabel == #"Work\u0009Team\u000AEast"#)
        let row = try #require(response.profiles.last)
        #expect(row.windows.count == 1)
        #expect(row.buckets?.map(\.id) == ["tool-1"])
        #expect(row.plan == nil)
        #expect(row.sameAccountAs == ["default"])
    }

    enum Limit: CaseIterable { case profiles, windows, buckets, bucketWindows }

    @Test(arguments: Limit.allCases) func overLimitRejectsOnlyItsContainer(_ limit: Limit) throws {
        let data = try FixtureConformanceTests.fixture("profile_usage_response")
        let root = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let rows = try #require(root["profiles"] as? [[String: Any]])
        var work = try #require(rows.first)
        let window = try #require((work["windows"] as? [[String: Any]])?.first)
        let bucket = try #require((work["buckets"] as? [[String: Any]])?.first)
        var all = rows
        switch limit {
        case .profiles: all = Array(repeating: work, count: 34)
        case .windows: work["windows"] = Array(repeating: window, count: 5)
        case .buckets: work["buckets"] = Array(repeating: bucket, count: 17)
        case .bucketWindows:
            work["buckets"] = [bucket, ["id": "overflow", "windows": Array(repeating: window, count: 3)]]
        }
        if limit != .profiles { all[0] = work }
        let frame = try FixtureConformanceTests.edited("profile_usage_response", ["profiles": all])
        let reply = RemiInboundEvent.decodeProfileUsage(type: "profile_usage_response", from: frame)
        if limit == .profiles {
            let request = try JSONDecoder().decode(ProfileUsageResponseMessage.self, from: data)
            #expect(reply == .profileUsageUnreadable(request.requestId))
        } else {
            guard case .profileUsageResponse(let response) = reply else { throw CocoaError(.coderReadCorrupt) }
            if limit == .bucketWindows {
                #expect(response.profiles.map(\.id) == ["work", "default"])
                #expect(response.profiles[0].buckets?.map(\.id) == ["codex-tool"])
            } else {
                #expect(response.profiles.map(\.id) == ["default"])
            }
        }
    }

    @Test func unreadableReplyNamesOnlyItsRequestAndUnreadableUpdateIsIgnored() throws {
        let golden = try FixtureConformanceTests.fixture("profile_usage_response")
        let reply = try JSONDecoder().decode(ProfileUsageResponseMessage.self, from: golden)
        let edits: [[String: Any?]] = [
            ["profiles": nil], ["profiles": NSNull()],
            ["padding": String(repeating: "x", count: ProfileStatusReply.maximumBytes)],
        ]
        for edit in edits {
            let frame = try FixtureConformanceTests.edited("profile_usage_response", edit)
            #expect(RemiInboundEvent.decodeProfileUsage(type: "profile_usage_response", from: frame)
                    == .profileUsageUnreadable(reply.requestId))
        }
        let update = try FixtureConformanceTests.edited("profile_usage_update", ["profiles": nil])
        #expect(RemiInboundEvent.decodeProfileUsage(type: "profile_usage_update", from: update) == nil)
        let id = try FixtureConformanceTests.edited("profile_usage_response", ["requestId": String(repeating: "x", count: 256)])
        #expect(RemiInboundEvent.decodeProfileUsage(type: "profile_usage_response", from: id) == nil)
    }

    #if DEBUG
    private actor Receipt {
        var events: [RemiInboundEvent] = []
        func append(_ event: RemiInboundEvent) { events.append(event) }
    }

    @Test func directConnectionDeliversTheNextFrameAfterMalformedUsage() async throws {
        let hello = try FixtureConformanceTests.edited("hello_ack_profile", [
            "profile": nil, "sessionId": nil, "capabilities": ["profile_status", "profile_usage"],
        ])
        let malformed = try FixtureConformanceTests.edited("profile_usage_response", ["profiles": nil])
        let badUpdate = try FixtureConformanceTests.edited("profile_usage_update", ["profiles": NSNull()])
        let update = try FixtureConformanceTests.fixture("profile_usage_update")
        let peer = try OwnedProfilePeer(hello: hello, afterHello: [malformed, badUpdate, update])
        peer.start()
        defer { peer.stop() }
        let port = try await peer.waitForPort()
        try #require(port >= 18_790)
        let receipt = Receipt()
        let url = try #require(URL(string: "ws://127.0.0.1:\(port)/ws"))
        let connection = RemiConnection(configuration: .init(url: url, clientVersion: "test", clientId: "usage-decode"),
            identity: ClientIdentity(), stateHandler: { _ in },
            eventHandler: { event in Task { await receipt.append(event) } })
        await connection.start()
        let expected = try #require(RemiInboundEvent.decodeProfileUsage(type: "profile_usage_response", from: malformed))
        let next = try #require(RemiInboundEvent.decodeProfileUsage(type: "profile_usage_update", from: update))
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while ContinuousClock.now < deadline {
            let events = await receipt.events
            if events.contains(expected) && events.contains(next) { break }
            try? await Task.sleep(for: .milliseconds(20))
        }
        await connection.stop()
        let events = await receipt.events
        #expect(events.contains(expected) && events.contains(next))
        #expect(events.filter { if case .hello = $0 { return true }; return false }.count == 1)
    }
    #endif
}
