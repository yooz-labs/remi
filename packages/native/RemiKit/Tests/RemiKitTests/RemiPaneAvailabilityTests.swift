import Foundation
@testable import RemiKit
import Testing
@testable import RemiUI

@MainActor
struct RemiPaneAvailabilityTests {
    private func ack(_ capabilities: [String], version: HubSupportAck.Version = .number(1)) -> HubSupportAck {
        HubSupportAck(protocolVersion: version, capabilities: capabilities, daemonVersion: "0.8.0")
    }

    @Test func terminalNeedsTerminalView() {
        let panes = RemiPaneAvailability(ack: ack(["terminal_view"]), isConnected: true)
        #expect(panes.terminal == .available)
        #expect(panes.files.isAvailable == false)
        #expect(panes.offeredPanes == [.chat, .terminal])
    }

    @Test func filesNeedFileDownload() {
        let panes = RemiPaneAvailability(ack: ack(["file_download", "workspaces"]), isConnected: true)
        #expect(panes.files == .available)
        #expect(panes.terminal.isAvailable == false)
        #expect(panes.offeredPanes == [.chat, .files])
    }

    @Test func bothAreOfferedTogether() {
        let panes = RemiPaneAvailability(ack: ack(["file_download", "terminal_view"]), isConnected: true)
        #expect(panes.offeredPanes == [.chat, .terminal, .files])
        #expect(panes.hasAnyPane)
    }

    @Test func legacyAckOffersNothingAndNamesTheUpdate() throws {
        let legacy = HubSupportAck(
            json: try WireJSON.parse(FixtureConformanceTests.fixture("hello_ack_legacy")))
        let panes = RemiPaneAvailability(ack: legacy, isConnected: true)
        #expect(panes.hasAnyPane == false)
        #expect(panes.offeredPanes == [.chat])
        let reason = try #require(panes.terminal.reason)
        #expect(reason.contains("cannot show the terminal of the attached session"))
        #expect(reason.contains("Update remi on that machine and restart it."))
        #expect(try #require(panes.files.reason).contains("download a file from the attached session"))
    }

    @Test func currentFixtureAdvertisesNeitherYet() throws {
        let current = HubSupportAck(json: try WireJSON.parse(FixtureConformanceTests.fixture("hello_ack")))
        #expect(RemiPaneAvailability(ack: current, isConnected: true).terminal.isAvailable == false)
    }

    @Test func unknownCapabilityIsIgnored() {
        let panes = RemiPaneAvailability(ack: ack(["hologram", "terminal_view"]), isConnected: true)
        #expect(panes.offeredPanes == [.chat, .terminal])
        let none = RemiPaneAvailability(ack: ack(["hologram"]), isConnected: true)
        #expect(none.offeredPanes == [.chat])
    }

    @Test func capabilityNamesMatchExactlyNotByCase() {
        #expect(RemiPaneAvailability(ack: ack(["Terminal_View"]), isConnected: true).terminal.isAvailable == false)
    }

    @Test func versionMismatchHidesPanesEvenWithCapabilities() throws {
        let panes = RemiPaneAvailability(
            ack: ack(["terminal_view", "file_download"], version: .number(2)), isConnected: true)
        #expect(panes.hasAnyPane == false)
        #expect(try #require(panes.terminal.reason).contains("Update this app."))
    }

    @Test func disconnectedOrUnansweredMachineOffersNothing() {
        let answered = ack(["terminal_view", "file_download"])
        #expect(RemiPaneAvailability(ack: answered, isConnected: false).hasAnyPane == false)
        #expect(RemiPaneAvailability(ack: nil, isConnected: true).hasAnyPane == false)
    }

    // MARK: Terminal menu reason (T1)

    private typealias Short = RemiPaneAvailability.TerminalMenuReason

    @Test func relayRouteNamesTheDirectSecureConnection() {
        let panes = RemiPaneAvailability(
            ack: ack(["terminal_view"]), isConnected: true, terminalBlock: PaneTransportPolicy.relayBlockedReason)
        #expect(panes.terminal.reason == PaneTransportPolicy.relayBlockedReason)
        #expect(panes.terminalUnavailableReason(isLiveSession: true, isHeadless: false) == Short.relay)
    }

    @Test func insecureDirectRouteNamesTheSecureProfile() {
        for block in [
            PaneTransportPolicy.insecureDirectReason,
            SecureDirectIneligibility.notSecureProfile.unavailableMessage,
            SecureDirectIneligibility.loopbackCompanion.unavailableMessage,
        ] {
            let panes = RemiPaneAvailability(ack: ack(["terminal_view"]), isConnected: true, terminalBlock: block)
            #expect(panes.terminal.reason == block)
            #expect(panes.terminalUnavailableReason(isLiveSession: true, isHeadless: false) == Short.notSecureDirect)
        }
    }

    @Test func versionOneHostWithoutTerminalViewNamesTheHostSetting() throws {
        let panes = RemiPaneAvailability(ack: ack(["workspaces"]), isConnected: true)
        let full = try #require(panes.terminal.reason)
        #expect(full != Short.hostCapability)
        #expect(panes.terminalUnavailableReason(isLiveSession: true, isHeadless: false) == Short.hostCapability)
    }

    @Test func otherBlocksKeepTheirFullReason() throws {
        let legacy = HubSupportAck(protocolVersion: .absent, capabilities: [], daemonVersion: nil)
        let old = RemiPaneAvailability(ack: legacy, isConnected: true)
        #expect(old.terminalUnavailableReason(isLiveSession: true, isHeadless: false) == old.terminal.reason)
        let newer = RemiPaneAvailability(ack: ack(["workspaces"], version: .number(2)), isConnected: true)
        #expect(newer.terminalUnavailableReason(isLiveSession: true, isHeadless: false) == newer.terminal.reason)
        let disconnected = RemiPaneAvailability(ack: ack(["workspaces"]), isConnected: false)
        #expect(
            disconnected.terminalUnavailableReason(isLiveSession: true, isHeadless: false)
                == disconnected.terminal.reason)
        let syncing = "This session is still syncing its conversation. Try again in a moment."
        let routed = RemiPaneAvailability(ack: ack(["terminal_view"]), isConnected: true, terminalBlock: syncing)
        #expect(routed.terminalUnavailableReason(isLiveSession: true, isHeadless: false) == syncing)
    }

    @Test func finishedOrHeadlessSessionIsUnavailableWhateverTheRoute() {
        let open = RemiPaneAvailability(ack: ack(["terminal_view"]), isConnected: true)
        #expect(open.terminalUnavailableReason(isLiveSession: true, isHeadless: false) == nil)
        #expect(open.terminalUnavailableReason(isLiveSession: false, isHeadless: false) == Short.session)
        #expect(open.terminalUnavailableReason(isLiveSession: true, isHeadless: true) == Short.session)
        let relay = RemiPaneAvailability(
            ack: ack(["terminal_view"]), isConnected: true, terminalBlock: PaneTransportPolicy.relayBlockedReason)
        #expect(relay.terminalUnavailableReason(isLiveSession: true, isHeadless: true) == Short.session)
    }

    @Test func onlyAgyThatTakesTypedChatIsHeadless() {
        #expect(RemiPaneAvailability.isHeadlessSession(harness: "agy", acceptsTypedChat: true))
        #expect(!RemiPaneAvailability.isHeadlessSession(harness: "agy", acceptsTypedChat: false))
        #expect(!RemiPaneAvailability.isHeadlessSession(harness: "claude", acceptsTypedChat: true))
        #expect(!RemiPaneAvailability.isHeadlessSession(harness: "codex", acceptsTypedChat: false))
    }

    @Test func anAdvertisedCapabilityIsNotOfferedOnABlockedRoute() {
        let reason = "Needs a secure connection."
        let panes = RemiPaneAvailability(
            ack: ack(["terminal_view", "file_download"]), isConnected: true, transportBlock: reason)
        #expect(panes.hasAnyPane == false)
        #expect(panes.terminal.reason == reason)
        #expect(panes.offeredPanes == [.chat])
    }

    @Test func chatIsAlwaysAvailable() {
        let panes = RemiPaneAvailability(ack: nil, isConnected: false)
        #expect(panes.state(for: .chat) == .available)
        #expect(panes.state(for: .files).isAvailable == false)
    }

    @Test func terminalCanBeOfferedWhileFilesStayBlockedOnDirectWSS() {
        let panes = RemiPaneAvailability(
            ack: ack(["terminal_view", "file_download"]),
            isConnected: true,
            terminalBlock: nil,
            filesBlock: "File downloads are not yet enabled.")
        #expect(panes.terminal == .available)
        #expect(panes.files == .unavailable(reason: "File downloads are not yet enabled."))
        #expect(panes.offeredPanes == [.chat, .terminal])
    }
}

#if DEBUG
@MainActor
struct MachineStoreHelloAckTests {
    @Test func storeKeepsVersionAndCapabilitiesOfTheLatestAck() throws {
        let origin = MachineEndpoint(host: "192.0.2.30", port: 28030)
        let store = MachineStore(endpoints: [origin], identity: ClientIdentity(), clientVersion: "test", clientId: "test")
        store.start()
        defer { store.stop() }
        #expect(store.machines.first?.helloAck == nil)
        let generation = try #require(store.connectionGenerations[origin])
        let ack = try JSONDecoder().decode(
            HelloAckMessage.self, from: FixtureConformanceTests.fixture("hello_ack_legacy"))
        store.receive(.hello(ack), from: origin, generation: generation)
        let kept = try #require(store.machines.first?.helloAck)
        #expect(kept == HubSupportAck(ack))
        #expect(kept.protocolVersion == .absent)
        #expect(kept.capabilities.isEmpty)
    }
}
#endif
