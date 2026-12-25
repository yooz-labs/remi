import Foundation
import Testing
@testable import RemiKit

#if DEBUG
@MainActor
struct ProfileUsageStoreTests {
    @Test func snapshotsStayWithTheirMachineAndOldHubsHaveNoUsage() throws {
        let endpoints = (1...3).map { MachineEndpoint(host: "192.0.2.\($0)", port: 28100) }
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
        var clock = now
        store.profileUsageNow = { clock }
        let generations = try endpoints.enumerated().map { offset, endpoint in
            let generation = try #require(store.connectionGenerations[endpoint])
            let key = Data(repeating: UInt8(offset + 1), count: 32)
            store.ownedObserveParentHello(endpoint, key: key)
            let hello = try FixtureConformanceTests.edited("hello_ack_profile", [
                "profile": nil, "sessionId": nil,
                "capabilities": offset == 2 ? ["profile_status"] : ["profile_status", "profile_usage"],
                "machine": ["id": try MachineIdentityVerifier.machineID(forPublicKey: key), "name": "Studio",
                            "platform": "darwin", "remiVersion": "0.9.8", "harnesses": ["claude"], "capabilities": []],
            ])
            store.receive(.hello(try JSONDecoder().decode(HelloAckMessage.self, from: hello), authorityPublicKey: key),
                          from: endpoint, generation: generation)
            return generation
        }
        let ids = try endpoints.map { endpoint in
            try #require(store.machines.first(where: { $0.endpoint == endpoint })?.id)
        }
        #expect(requests.isEmpty)
        for id in ids { store.requestProfileUsage(machineID: id) }
        #expect(requests.map(\.type) == ["profile_usage_request", "profile_usage_request"])
        #expect(!store.supportsProfileUsage(machineID: ids[2]))
        #expect(store.lastKnownProfileUsage(machineID: ids[2]).isEmpty)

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
        try send("profile_usage_response", on: 0, edits: ["requestId": first, "timestamp": WireTimestamp.string(from: now)])
        let alt: [[String: Any]] = [[
            "id": "work", "label": "Another profile", "billing": "subscription", "refreshSource": "codex",
            "windows": [["id": "weekly", "source": "codex", "usedPercent": 16, "observedAt": 1_767_225_600_000]],
            "thresholds": ["warn": 90, "offer": 95],
        ]]
        try send("profile_usage_response", on: 1, edits: ["requestId": second, "profiles": alt])
        #expect(store.lastKnownProfileUsage(machineID: ids[0]).first?.windows.first?.usedPercent == 90)
        #expect(store.lastKnownProfileUsage(machineID: ids[1]).first?.windows.first?.usedPercent == 16)

        store.refreshProfileUsage(machineID: ids[0], profileID: "work")
        let refresh = try #require(requests.last)
        #expect(refresh.type == "profile_usage_refresh_request")
        #expect(store.profileUsageRefreshState(machineID: ids[0], profileID: "work").isPending)
        store.refreshProfileUsage(machineID: ids[0], profileID: "work")
        #expect(requests.count == 3)
        try send("profile_usage_response_timeout", on: 0, edits: [
            "requestId": refresh.id, "timestamp": WireTimestamp.string(from: now),
        ])
        #expect(store.profileUsageRefreshState(machineID: ids[0], profileID: "work").result == .reported(.init(.timeout)))
        #expect(store.lastKnownProfileUsage(machineID: ids[0]).first?.windows.first?.usedPercent == 90)
        clock = now.addingTimeInterval(29)
        #expect(!store.canRefreshProfileUsage(machineID: ids[0], profileID: "work", now: clock))
        clock = now.addingTimeInterval(30)
        #expect(store.canRefreshProfileUsage(machineID: ids[0], profileID: "work", now: clock))
        try send("profile_usage_update", on: 0)
        #expect(store.lastKnownProfileUsage(machineID: ids[0]).map(\.id) == ["default"])
        #expect(store.lastKnownProfileUsage(machineID: ids[1]).map(\.id) == ["work"])

        store.receive(.retrying(attempt: 1, delaySeconds: 1), from: endpoints[1], generation: generations[1])
        try send("profile_usage_update", on: 1)
        #expect(!store.profileUsageIsCurrent(machineID: ids[1]))
        #expect(store.lastKnownProfileUsage(machineID: ids[1]).map(\.id) == ["work"])
    }
}
#endif
