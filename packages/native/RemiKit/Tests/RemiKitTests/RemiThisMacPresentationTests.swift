import Foundation
import Testing
@testable import RemiKit
import RemiUI

struct RemiThisMacPresentationTests {
    let app = ClientIdentity()
    let hub = ClientIdentity()

    var responder: LocalHubResponder {
        LocalHubResponder(port: 18794, authRequired: true, fingerprint: hub.fingerprint)
    }

    @Test func setupAndExplicitAddUseTheExpectedActions() {
        let stopped = resolve(.unsaved, observation: nil)
        #expect(stopped.title == "Remi isn't running on this Mac")
        #expect(stopped.commands == ["brew install yooz-labs/tap/remi", "remi start", "remi --install"])
        #expect(stopped.actions == [.check])
        let found = resolve(.unsaved, observation: responder)
        #expect(found.title == "Remi is running on this Mac")
        #expect(found.detail.contains("18794"))
        #expect(found.detail.contains(hub.fingerprint.prefix(8)))
        #expect(found.actions == [.add, .check])
    }

    @Test func approvalUsesTheAppKeyAndOffersTheExistingLinkPath() {
        let pending = resolve(.saved(machineID: "local", status: .waitingForApproval(fingerprint: app.fingerprint),
            admission: nil), observation: responder)
        #expect(pending.title == "Waiting for approval on this Mac")
        #expect(pending.commands == [
            "remi authorize \(app.fingerprint) --label \"Remi for Mac\"", "remi keys", "remi pair"
        ])
        #expect(pending.commands.first?.contains(hub.fingerprint) == false)
        #expect(pending.actions == [.check, .pastePairingLink])
    }

    @Test func changedPinMovedPinAndDiscoveryOnlyHaveDifferentActions() {
        let changed = resolve(.changed(machineID: "local", savedFingerprint: app.fingerprint), observation: responder)
        #expect(changed.warning)
        #expect(changed.detail.contains(app.fingerprint.prefix(8)))
        #expect(changed.detail.contains(hub.fingerprint.prefix(8)))
        #expect(changed.actions == [.forget, .check])
        #expect(resolve(.moved(machineID: "local", allowsLocalConnection: true),
                        observation: responder).actions == [.connectMoved, .check])
        #expect(resolve(.moved(machineID: "local", allowsLocalConnection: false),
                        observation: responder).actions == [.check])
        for hint in [
            LocalHubResponder(port: 18794, authRequired: false, fingerprint: hub.fingerprint),
            LocalHubResponder(port: 18794, authRequired: true, fingerprint: nil)
        ] {
            let warning = resolve(.unsaved, observation: hint)
            #expect(warning.warning)
            #expect(warning.actions == [.check])
        }
    }

    @Test func connectedSetupHandlesInstalledNoneOmittedAndOlderHub() throws {
        let installed = try JSONDecoder().decode(LocalHubStatus.self, from: FixtureConformanceTests.fixture("hub_status"))
        let connected = resolve(.saved(machineID: "local", status: .connected,
            admission: .hub(support: .supported, facts: installed)), observation: responder)
        #expect(connected.title == "This Mac, remi 0.7.4-dev.1")
        #expect(connected.detail == "Set to start at login.")
        #expect(connected.actions == [.open] && connected.commands.isEmpty)

        let none = try JSONDecoder().decode(LocalHubStatus.self, from: Data(#"{"autostart":"none"}"#.utf8))
        let manual = resolve(.saved(machineID: "local", status: .connected,
            admission: .hub(support: .supported, facts: none)), observation: responder)
        #expect(manual.commands == ["remi --install"])

        let omitted = try JSONDecoder().decode(LocalHubStatus.self, from: Data(#"{"hubVersion":"0.7.4-dev.1"}"#.utf8))
        for facts in [omitted, nil] {
            let unknown = resolve(.saved(machineID: "local", status: .connected,
                admission: .hub(support: .supported, facts: facts)), observation: responder)
            #expect(unknown.detail == "Start at login is unknown.")
            #expect(unknown.commands.isEmpty)
        }
    }

    @Test func standaloneUnverifiedAndProtocolMismatchStayOutsideConnectedState() {
        let standalone = resolve(.saved(machineID: "local", status: .connected, admission: .standalone), observation: responder)
        #expect(standalone.title == "Remi session on this Mac")
        #expect(standalone.actions == [.check] && standalone.commands == ["remi start"])
        let waiting = resolve(.saved(machineID: "local", status: .connecting, admission: nil), observation: responder)
        #expect(waiting.actions == [.check])
        let ack = HubSupportAck(protocolVersion: .number(42))
        let support = HubSupport.check(ack)
        let incompatible = resolve(.saved(machineID: "local", status: .connected,
            admission: .hub(support: support, facts: nil)), observation: responder)
        #expect(incompatible.title == "Remi protocol mismatch")
        #expect(incompatible.detail == support.message)
        #expect(incompatible.actions.isEmpty)
        let missing = HubSupport.check(ack, needs: [.workspaces], clientVersion: 42)
        let unsupported = resolve(.saved(machineID: "local", status: .connected,
            admission: .hub(support: missing, facts: nil)), observation: responder)
        #expect(unsupported.title == "Remi feature unavailable")
        #expect(unsupported.detail == missing.message)
        #expect(unsupported.actions.isEmpty)
    }

    @Test @MainActor func onlyCurrentMatchedHubAndCapabilityCanShowAnObservedHold() throws {
        let endpoint = MachineEndpoint(host: "127.0.0.1", port: responder.port, expectedFingerprint: hub.fingerprint)
        let store = MachineStore(endpoints: [endpoint], identity: app, clientVersion: "MH2B", clientId: "owned-status")
        store.ownedSuppressConnectionStart = true
        store.start()
        defer { store.stop() }
        let generation = try #require(store.connectionGenerations[endpoint])
        let decoder = JSONDecoder()
        var oldHello = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("hello_ack_config")) as? [String: Any])
        oldHello["capabilities"] = nil
        oldHello["protocolVersion"] = nil
        let legacy = try decoder.decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: oldHello))
        let capable = try decoder.decode(HelloAckMessage.self, from: FixtureConformanceTests.fixture("hello_ack_config"))
        let holding = try decoder.decode(LocalHubStatus.self, from: FixtureConformanceTests.fixture("hub_status_keep_awake"))
        store.ownedObserveParentHello(endpoint, key: hub.publicKeyRaw)
        let epoch = try #require(store.ownedParentEpoch(endpoint))
        func hello(_ ack: HelloAckMessage) {
            store.receive(.hello(ack, authorityPublicKey: hub.publicKeyRaw),
                from: endpoint, generation: generation, callbackEpoch: epoch)
        }
        func status(_ status: LocalHubStatus) {
            store.receive(.hubStatus(status), from: endpoint, generation: generation, callbackEpoch: epoch)
        }
        hello(legacy)
        status(holding)
        #expect(store.localHubLevel1(responder) == .unknown)
        #expect(store.localHubConfigRoute(responder) == nil)

        hello(capable)
        status(holding)
        #expect(store.localHubLevel1(responder) == .holding)
        #expect(store.localHubConfigRoute(responder) != nil)
        let changed = LocalHubResponder(port: responder.port, authRequired: true, fingerprint: app.fingerprint)
        let moved = LocalHubResponder(port: 18798, authRequired: true, fingerprint: hub.fingerprint)
        for different in [changed, moved, nil] {
            #expect(store.localHubLevel1(different) == .unknown)
            #expect(store.localHubConfigRoute(different) == nil)
        }

        for malformed in [
            #"{"keepAwake":{"level1":"future"}}"#,
            #"{"keepAwake":{"level1":"holding","level1Sessions":"1"}}"#,
            #"{"keepAwake":{"level1":"holding","level1Sessions":null}}"#,
            #"{"keepAwake":{"level1":"holding","level1Sessions":0}}"#,
            #"{"keepAwake":{"level1":"holding","level1Sessions":-1}}"#,
            #"{"keepAwake":false}"#,
            #"{}"#
        ] {
            status(holding)
            #expect(store.localHubLevel1(responder) == .holding)
            status(try decoder.decode(LocalHubStatus.self, from: Data(malformed.utf8)))
            #expect(store.localHubLevel1(responder) == .unknown, "\(malformed)")
        }
        // The non-holding states arrive as the wire sends them and replace an earlier hold.
        for (json, level1, sessions) in [
            (#"{"keepAwake":{"level1":"idle","level1Sessions":0}}"#, LocalHubStatus.Level1.idle, 0),
            (#"{"keepAwake":{"level1":"off"}}"#, .off, nil),
            (#"{"keepAwake":{"level1":"unsupported"}}"#, .unsupported, nil)
        ] as [(String, LocalHubStatus.Level1, Int?)] {
            let decoded = try decoder.decode(LocalHubStatus.self, from: Data(json.utf8))
            #expect(decoded.keepAwake?.level1 == level1)
            #expect(decoded.keepAwake?.level1Sessions == sessions)
            status(holding)
            status(decoded)
            #expect(store.localHubLevel1(responder) == level1)
        }
        status(holding)
        store.ownedResetParentHello(endpoint)
        status(holding)
        #expect(store.localHubLevel1(responder) == .unknown)
        #expect(store.localHubConfigRoute(responder) == nil)
    }

    @Test(arguments: LocalHubStatus.Level1.allCases)
    func levelOneHasAPlainLanguageLabel(_ level1: LocalHubStatus.Level1) {
        let labels: [LocalHubStatus.Level1: String] = [
            .holding: "Keeping this Mac awake", .idle: "Idle", .off: "Off",
            .unknown: "Unknown", .unsupported: "Unsupported"
        ]
        #expect(RemiThisMacPresentation.keepAwakeState(level1) == labels[level1])
    }

    private func resolve(_ match: LocalHubMatch, observation: LocalHubResponder?) -> RemiThisMacPresentation {
        RemiThisMacPresentation.resolve(observation, match: match, appFingerprint: app.fingerprint)
    }
}
