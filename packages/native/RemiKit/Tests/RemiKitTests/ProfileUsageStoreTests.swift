import Foundation
import Testing
@testable import RemiKit

#if DEBUG
@MainActor
struct ProfileUsageStoreTests {
    @Test func snapshotsStayWithTheirMachineAndOldHubsHaveNoUsage() throws {
        let endpoints = (1...5).map { MachineEndpoint(host: "192.0.2.\($0)", port: 28100) }
        let store = MachineStore(endpoints: endpoints, identity: ClientIdentity(), clientVersion: "test", clientId: "usage")
        store.ownedSuppressConnectionStart = true
        var requests: [ProfileUsageRequestMessage] = []
        store.profileFrameSender = { data in
            if let request = try? JSONDecoder().decode(ProfileUsageRequestMessage.self, from: data) {
                requests.append(request)
            }
            return .handedOff
        }
        store.start()
        defer { store.stop() }

        let now = ProfileUsageTests.now
        let started = ContinuousClock.now
        var clock = started
        store.profileUsageNow = { now.addingTimeInterval(-600) }
        store.profileUsageUptime = { clock }
        func admit(_ offset: Int) throws -> UUID {
            let endpoint = endpoints[offset]
            let generation = try #require(store.connectionGenerations[endpoint])
            let key = offset == 3 ? nil : Data(repeating: UInt8(offset + 1), count: 32)
            store.ownedObserveParentHello(endpoint, key: key)
            let capabilities: [String] = switch offset {
            case 2: ["profile_status"]
            case 4: ["profile_usage"]
            default: ["profile_status", "profile_usage"]
            }
            let machine = try key.map { key in
                ["id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": "Studio",
                 "platform": "darwin", "remiVersion": "0.9.8", "harnesses": ["claude"], "capabilities": []] as [String: Any]
            }
            let hello = try FixtureConformanceTests.edited("hello_ack_profile", [
                "profile": nil, "sessionId": nil, "capabilities": capabilities, "machine": machine,
            ])
            store.receive(.hello(try JSONDecoder().decode(HelloAckMessage.self, from: hello), authorityPublicKey: key),
                          from: endpoint, generation: generation)
            return generation
        }
        let generations = try endpoints.indices.map(admit)
        let ids = try endpoints.map { endpoint in
            try #require(store.machines.first(where: { $0.endpoint == endpoint })?.id)
        }
        #expect(requests.isEmpty)
        for id in ids { store.requestProfileUsage(machineID: id) }
        #expect(requests.map(\.type) == ["profile_usage_request", "profile_usage_request"])
        #expect(!store.supportsProfileUsage(machineID: ids[2]))
        #expect(store.lastKnownProfileUsage(machineID: ids[2]).isEmpty)
        #expect(store.profileUsageRoute(machineID: ids[3]) == nil)
        #expect(!store.supportsProfileUsage(machineID: ids[3]))
        #expect(!store.supportsProfileUsage(machineID: ids[4]))

        func send(_ name: String, on index: Int, edits: [String: Any?] = [:]) throws {
            let data = try FixtureConformanceTests.edited(name, edits)
            let event = name == "profile_usage_update"
                ? RemiInboundEvent.profileUsageUpdate(try JSONDecoder().decode(ProfileUsageUpdateMessage.self, from: data))
                : .profileUsageResponse(try JSONDecoder().decode(ProfileUsageResponseMessage.self, from: data))
            store.receive(event, from: endpoints[index], generation: generations[index])
        }
        let first = try #require(requests.first?.id)
        let second = try #require(requests.dropFirst().first?.id)
        try send("profile_usage_response", on: 1, edits: ["requestId": first])
        #expect(store.lastKnownProfileUsage(machineID: ids[1]).isEmpty)
        try send("profile_usage_response", on: 0, edits: ["requestId": first, "timestamp": now.formatted(.iso8601)])
        let alt: [[String: Any]] = [[
            "id": "work", "label": "Another profile", "billing": "subscription", "refreshSource": "codex",
            "windows": [["id": "codex:weekly", "source": "codex", "usedPercent": 16, "observedAt": 1_767_225_600_000]],
            "thresholds": ["warn": 90, "offer": 95],
        ]]
        try send("profile_usage_response", on: 1, edits: ["requestId": second, "profiles": alt,
            "timestamp": WireTimestamp.string(from: now.addingTimeInterval(-1200))])
        #expect(store.lastKnownProfileUsage(machineID: ids[0]).first?.windows.first?.usedPercent == 90)
        #expect(store.lastKnownProfileUsage(machineID: ids[1]).first?.windows.first?.usedPercent == 16)
        let deviceNow = now.addingTimeInterval(-600)
        #expect(store.profileUsageHubTime(machineID: ids[1], deviceNow: deviceNow) == now.addingTimeInterval(-1200))
        let reset = try ProfileUsageTests.window(["resetsAt": now.addingTimeInterval(-300).timeIntervalSince1970])
        let ahead = ProfileUsageWindowPresentation(reset, blocked: false,
            now: store.profileUsageHubTime(machineID: ids[0], deviceNow: deviceNow))
        let behind = ProfileUsageWindowPresentation(reset, blocked: false,
            now: store.profileUsageHubTime(machineID: ids[1], deviceNow: deviceNow))
        #expect(ahead.fraction == nil && behind.fraction != nil)

        store.refreshProfileUsage(machineID: ids[0], profileID: "work")
        let refresh = try #require(requests.last)
        #expect(refresh.type == "profile_usage_refresh_request")
        #expect(store.profileUsageRefreshState(machineID: ids[0], profileID: "work").isPending)
        store.refreshProfileUsage(machineID: ids[0], profileID: "work")
        #expect(requests.count == 3)
        let original = try FixtureConformanceTests.edited("profile_usage_response", [:])
        let originalRows = try #require((JSONSerialization.jsonObject(with: original) as? [String: Any])?["profiles"])
        try send("profile_usage_update", on: 0, edits: ["profiles": alt, "timestamp": "unreadable"])
        #expect(store.lastKnownProfileUsage(machineID: ids[0]).first?.windows.first?.usedPercent == 16)
        #expect(store.profileUsageHubTime(machineID: ids[0], deviceNow: deviceNow) == now)
        try send("profile_usage_update", on: 0, edits: ["profiles": originalRows,
            "timestamp": WireTimestamp.string(from: now.addingTimeInterval(-120))])
        #expect(store.profileUsageRefreshState(machineID: ids[0], profileID: "work").isPending)
        #expect(store.profileUsageHubTime(machineID: ids[0], deviceNow: deviceNow) == now)
        try send("profile_usage_response_no_live_session", on: 0, edits: [
            "requestId": refresh.id, "timestamp": WireTimestamp.string(from: now),
        ])
        #expect(store.profileUsageRefreshState(machineID: ids[0], profileID: "work").result == .reported(.init(.noLiveSession)))
        #expect(store.lastKnownProfileUsage(machineID: ids[0]).first?.windows.first?.usedPercent == 90)
        clock = started.advanced(by: .seconds(29))
        #expect(!store.canRefreshProfileUsage(machineID: ids[0], profileID: "work", now: clock))
        clock = started.advanced(by: .seconds(30))
        #expect(store.canRefreshProfileUsage(machineID: ids[0], profileID: "work", now: clock))
        store.refreshProfileUsage(machineID: ids[0], profileID: "work")
        let unreadable = try #require(requests.last?.id)
        store.receive(.profileUsageUnreadable(unreadable), from: endpoints[0], generation: generations[0])
        #expect(store.profileUsageRefreshState(machineID: ids[0], profileID: "work").result == .failed(.unreadable))
        #expect(store.profileUsageIsCurrent(machineID: ids[0]))

        clock = clock.advanced(by: .seconds(30))
        store.refreshProfileUsage(machineID: ids[0], profileID: "work")
        let rejected = try #require(requests.last?.id)
        let error = try JSONDecoder().decode(ErrorMessage.self, from: JSONSerialization.data(withJSONObject: [
            "type": "error", "id": UUID().uuidString, "timestamp": WireTimestamp.string(from: now),
            "code": "AUTH_REQUIRED", "message": "Paired profile usage connection required",
            "details": ["requestId": rejected],
        ]))
        store.receive(.error(error), from: endpoints[0], generation: generations[0])
        #expect(store.profileUsageListFailure(machineID: ids[0]) == .machineError)
        #expect(!store.profileUsageIsCurrent(machineID: ids[0]))
        try send("profile_usage_update", on: 0)
        #expect(store.lastKnownProfileUsage(machineID: ids[0]).map(\.id) == ["work", "default"])
        #expect(store.lastKnownProfileUsage(machineID: ids[1]).map(\.id) == ["work"])
        store.requestProfileUsage(machineID: ids[0])
        #expect(requests.last?.type == "profile_usage_request")
        #expect(requests.last?.id != rejected)

        store.refreshProfileUsage(machineID: ids[1], profileID: "work")
        #expect(store.profileUsageRefreshState(machineID: ids[1], profileID: "work").isPending)
        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: endpoints[1], generation: generations[1])
        #expect(store.profileUsageRefreshState(machineID: ids[1], profileID: "work") == .init())
        try send("profile_usage_update", on: 1)
        #expect(!store.profileUsageIsCurrent(machineID: ids[1]))
        #expect(store.lastKnownProfileUsage(machineID: ids[1]).map(\.id) == ["work"])

        _ = try admit(1)
        store.requestProfileUsage(machineID: ids[1])
        let reconnected = try #require(requests.last?.id)
        try send("profile_usage_response", on: 1, edits: ["requestId": reconnected, "profiles": alt,
            "timestamp": now.addingTimeInterval(-1300).formatted(.iso8601)])
        #expect(store.profileUsageClockOffset(machineID: ids[1]) == -700)

        store.forgetProfileUsage(machineIDs: [ids[0]])
        #expect(store.lastKnownProfileUsage(machineID: ids[0]).isEmpty)
        #expect(store.profileUsageClockOffset(machineID: ids[0]) == 0)

        // Pairing at the reused address creates a different machine lifetime and key.
        let index = try #require(store.machines.firstIndex(where: { $0.id == ids[1] }))
        let previous = store.machines[index]
        var replacement = MachineState(endpoint: endpoints[1], displayName: "Replacement")
        replacement.helloAck = previous.helloAck
        replacement.bindAuthenticatedPublicKey(Data(repeating: 23, count: 32))
        store.machines[index] = replacement
        let cached = try #require(store.profileUsage.machines[ids[1]])
        #expect(store.lastKnownProfileUsage(machineID: replacement.id).isEmpty)
        #expect(store.profileUsageClockOffset(machineID: replacement.id) == 0)
        store.profileUsage.machines[replacement.id] = .init(lifetime: replacement.pairingLifetime,
            machineKey: cached.machineKey, profiles: cached.profiles, route: cached.route)
        #expect(store.lastKnownProfileUsage(machineID: replacement.id).isEmpty, "A changed key alone retires readings")
        store.profileUsage.machines[replacement.id] = .init(lifetime: cached.lifetime,
            machineKey: replacement.durableMachinePublicKey, profiles: cached.profiles, route: cached.route)
        #expect(store.lastKnownProfileUsage(machineID: replacement.id).isEmpty, "A new pairing alone retires readings")
    }
}
#endif
