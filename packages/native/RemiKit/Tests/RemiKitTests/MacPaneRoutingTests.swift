import Foundation
import SwiftUI
import Testing
@testable import RemiKit
@testable import RemiUI

@MainActor
@Suite struct MacPaneRoutingTests {
    static let sharedSession = "00000000-0000-4000-8000-0000000000a1"
    static let otherSession = "00000000-0000-4000-8000-0000000000b2"
    static let stamp = "2026-12-14T00:00:00.000Z"
    static let viewID = "AAECAwQFBgcICQoLDA0ODw"

    private static var terminalOnlyAvailability: RemiPaneAvailability {
        RemiPaneAvailability(
            ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["terminal_view", "file_download"]),
            isConnected: true,
            terminalBlock: nil,
            filesBlock: PaneTransportPolicy.fileDownloadDisabledReason
        )
    }

    private static var bothCapabilitiesAvailability: RemiPaneAvailability {
        RemiPaneAvailability(
            ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["terminal_view", "file_download"]),
            isConnected: true,
            terminalBlock: nil,
            filesBlock: nil
        )
    }

    private static var relayBlockedAvailability: RemiPaneAvailability {
        RemiPaneAvailability(
            ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["terminal_view", "file_download"]),
            isConnected: true,
            terminalBlock: PaneTransportPolicy.relayBlockedReason,
            filesBlock: PaneTransportPolicy.fileDownloadDisabledReason
        )
    }

    private static var plainWSBlockedAvailability: RemiPaneAvailability {
        RemiPaneAvailability(
            ack: HubSupportAck(protocolVersion: .number(1), capabilities: ["terminal_view"]),
            isConnected: true,
            terminalBlock: PaneTransportPolicy.insecureDirectReason,
            filesBlock: PaneTransportPolicy.fileDownloadDisabledReason
        )
    }

    // MARK: - Pure Router Invariants

    @Test func macOffersTerminalOnlyWhenCurrentlyAvailableAndNeverOffersFiles() {
        #expect(RemiSessionPaneRouter.offeredMacPanes(for: Self.terminalOnlyAvailability) == [.chat, .terminal])
        // Even if file downloads were marked available in an override, Mac keeps file controls disabled.
        #expect(RemiSessionPaneRouter.offeredMacPanes(for: Self.bothCapabilitiesAvailability) == [.chat, .terminal])
        #expect(RemiSessionPaneRouter.offeredMacPanes(for: Self.relayBlockedAvailability) == [.chat])
        #expect(RemiSessionPaneRouter.offeredMacPanes(for: Self.plainWSBlockedAvailability) == [.chat])
        #expect(RemiSessionPaneRouter.offeredMacPanes(for: RemiPaneAvailability(ack: nil, isConnected: false)) == [.chat])
    }

    @Test func switchingBetweenTwoMachinesWithSameSessionIDClosesAndDiscardsPreviousTerminal() {
        let genA = UUID()
        let genB = UUID()
        let routeA = RemiSessionPaneRoute(machineID: "machine-alpha", sessionID: Self.sharedSession, routeGeneration: genA)
        let routeB = RemiSessionPaneRoute(machineID: "machine-beta", sessionID: Self.sharedSession, routeGeneration: genB)

        var router = RemiSessionPaneRouter()
        let initial = router.synchronize(route: routeA, availability: Self.terminalOnlyAvailability)
        #expect(initial.openTerminal == nil)
        #expect(initial.leaveTerminal == nil)
        #expect(router.selectedPane == .chat)
        #expect(router.currentRoute == routeA)

        // Open terminal on machine A.
        let openA = router.select(.terminal, route: routeA, availability: Self.terminalOnlyAvailability)
        #expect(openA.openTerminal == routeA)
        #expect(openA.leaveTerminal == nil)
        #expect(router.selectedPane == .terminal)
        #expect(router.openedTerminalRoute == routeA)

        // Selecting .files is ignored on Mac.
        let filesIgnored = router.select(.files, route: routeA, availability: Self.bothCapabilitiesAvailability)
        #expect(filesIgnored == RemiSessionPaneRouter.Transition())
        #expect(router.selectedPane == .terminal)

        // Switch to machine B with the exact same session ID: previous terminal on A is closed and discarded.
        let switchToB = router.synchronize(route: routeB, availability: Self.terminalOnlyAvailability)
        #expect(switchToB.leaveTerminal == routeA)
        #expect(switchToB.openTerminal == nil)
        #expect(switchToB.discardPaneState)
        #expect(router.selectedPane == .chat)
        #expect(router.currentRoute == routeB)
        #expect(router.openedTerminalRoute == nil)

        // Stale selection targeting machine A must be ignored.
        let staleSelect = router.select(.terminal, route: routeA, availability: Self.terminalOnlyAvailability)
        #expect(staleSelect == RemiSessionPaneRouter.Transition())
        #expect(router.selectedPane == .chat)
        #expect(router.openedTerminalRoute == nil)

        // Target guard rejects stale machine A while admitting current machine B.
        #expect(!RemiSessionPaneRouter.targetsCurrentSession(
            machineID: "machine-alpha", sessionID: Self.sharedSession, currentRoute: router.currentRoute
        ))
        #expect(RemiSessionPaneRouter.targetsCurrentSession(
            machineID: "machine-beta", sessionID: Self.sharedSession, currentRoute: router.currentRoute
        ))
    }

    @Test func routeGenerationChangeAndWithdrawnAvailabilityDiscardTerminalState() {
        let gen1 = UUID()
        let gen2 = UUID()
        let route1 = RemiSessionPaneRoute(machineID: "machine-alpha", sessionID: Self.sharedSession, routeGeneration: gen1)
        let route2 = RemiSessionPaneRoute(machineID: "machine-alpha", sessionID: Self.sharedSession, routeGeneration: gen2)

        var router = RemiSessionPaneRouter()
        _ = router.synchronize(route: route1, availability: Self.terminalOnlyAvailability)
        let opened = router.select(.terminal, route: route1, availability: Self.terminalOnlyAvailability)
        #expect(opened.openTerminal == route1)

        // Child reconnect/rebind changes routeGeneration: old pane closes and returns to chat.
        let rebind = router.synchronize(route: route2, availability: Self.terminalOnlyAvailability)
        #expect(rebind.leaveTerminal == route1)
        #expect(rebind.discardPaneState)
        #expect(router.selectedPane == .chat)
        #expect(router.openedTerminalRoute == nil)

        // Reopen on gen2, then withdraw eligibility (e.g., capability dropped or disconnected).
        let reopened = router.select(.terminal, route: route2, availability: Self.terminalOnlyAvailability)
        #expect(reopened.openTerminal == route2)
        let withdrawn = router.synchronize(route: route2, availability: Self.plainWSBlockedAvailability)
        #expect(withdrawn.leaveTerminal == route2)
        #expect(withdrawn.discardPaneState)
        #expect(router.selectedPane == .chat)
        #expect(router.openedTerminalRoute == nil)

        // Disappearing while terminal is open returns the active route to leave.
        _ = router.synchronize(route: route2, availability: Self.terminalOnlyAvailability)
        _ = router.select(.terminal, route: route2, availability: Self.terminalOnlyAvailability)
        #expect(router.leaveCurrentTerminal() == route2)
        #expect(router.selectedPane == .chat)
        #expect(router.openedTerminalRoute == nil)
    }

    // MARK: - AppKit / Cross-Platform Terminal Display Concealment

    @Test func terminalDisplayConcealsOnResignActiveHideOrNonActiveScenePhase() {
        #expect(!RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: false, hiddenOrBackgrounded: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: true, hiddenOrBackgrounded: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: false, hiddenOrBackgrounded: true, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .inactive, resignedActive: false, hiddenOrBackgrounded: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .background, resignedActive: false, hiddenOrBackgrounded: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: true, hiddenOrBackgrounded: false, runningForPreviews: true
        ))
        #expect(!RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .inactive, resignedActive: false, hiddenOrBackgrounded: false, runningForPreviews: true
        ))
    }

    // MARK: - Two-Machine Equal Session ID Store Routing & Image Targeting

    #if DEBUG
    private static func decodeFrame<T: Decodable>(_ fields: [String: Any]) throws -> T {
        var object = fields
        object["id"] = UUID().uuidString.lowercased()
        object["timestamp"] = stamp
        return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    @MainActor
    private final class MachineHarness {
        let store: MachineStore
        let directory: URL
        let machineA: String
        let machineB: String
        let childA: MachineEndpoint
        let childB: MachineEndpoint
        var sentFrames: [String] = []

        init() throws {
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("remi-mac-pane-routing-\(UUID())", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            self.directory = dir

            let store = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "test", clientId: "mac-pane-test")
            store.reconcileSecureProfiles(from: SecureDirectProfileStore(directory: dir))
            store.ownedSuppressConnectionStart = true
            store.start()

            func registerMachine(host: String, rootPort: Int, childPort: Int, keyByte: UInt8, name: String) throws -> (String, MachineEndpoint) {
                let authority = Data(repeating: keyByte, count: 32)
                let machineID = try MachineIdentityVerifier.machineID(forPublicKey: authority)
                let origin = MachineEndpoint.secureDirect(host: host, port: rootPort, expectedPublicKey: authority.base64EncodedString())
                store.addMachine(origin, displayName: name)
                let rootGen = try #require(store.connectionGenerations[origin])
                let descriptor: [String: Any] = [
                    "id": machineID, "name": name, "platform": "darwin",
                    "remiVersion": "0.9.4", "harnesses": ["claude"], "capabilities": ["workspaces"],
                ]
                let rootAck: HelloAckMessage = try MacPaneRoutingTests.decodeFrame([
                    "type": "hello_ack", "serverVersion": "0.9.4", "protocolVersion": 1,
                    "capabilities": ["workspaces"], "machine": descriptor,
                ])
                store.ownedObserveParentHello(origin, key: authority)
                store.receive(.hello(rootAck, authorityPublicKey: authority), from: origin, generation: rootGen)
                store.receive(.connected(sessionId: nil), from: origin, generation: rootGen)

                let list: SessionListResponse = try MacPaneRoutingTests.decodeFrame([
                    "type": "session_list_response", "requestId": "list-\(name)",
                    "sessions": [[
                        "sessionId": MacPaneRoutingTests.sharedSession,
                        "projectPath": "/tmp/\(name)",
                        "status": "active",
                        "source": "daemon",
                        "wsPort": childPort,
                        "canAttach": true,
                        "harness": "claude",
                        "harnessSessionId": "claude-\(name)",
                        "claudeSessionId": "claude-\(name)",
                    ]],
                    "daemonPorts": [childPort],
                    "machine": descriptor,
                ])
                store.receive(.sessions(list), from: origin, generation: rootGen)

                let child = origin.sessionChild(port: childPort)
                let childGen = try #require(store.connectionGenerations[child])
                store.ownedObserveParentHello(child, key: authority)
                let childAck: HelloAckMessage = try MacPaneRoutingTests.decodeFrame([
                    "type": "hello_ack", "serverVersion": "0.9.4", "protocolVersion": 1,
                    "sessionId": MacPaneRoutingTests.sharedSession,
                    "capabilities": ["terminal_view", "native_image_ingress", "image_staging", "image_insertion"],
                    "machine": descriptor,
                ])
                store.receive(.hello(childAck, authorityPublicKey: authority), from: child, generation: childGen)
                store.receive(.connected(sessionId: MacPaneRoutingTests.sharedSession), from: child, generation: childGen)
                store.routeBySession[store.sessionKey(machineID: machineID, sessionID: MacPaneRoutingTests.sharedSession)] = child
                return (machineID, child)
            }

            let (idA, cA) = try registerMachine(host: "192.0.2.10", rootPort: 28100, childPort: 28101, keyByte: 3, name: "Alpha")
            let (idB, cB) = try registerMachine(host: "192.0.2.20", rootPort: 28200, childPort: 28201, keyByte: 4, name: "Beta")
            self.store = store
            self.machineA = idA
            self.machineB = idB
            self.childA = cA
            self.childB = cB
            store.paneFrameSender = { [weak self] frame in
                self?.sentFrames.append(frame)
            }
        }

        func availability(machineID: String, sessionID: String) -> RemiPaneAvailability {
            let inputs = store.paneAvailabilityInputs(machineID: machineID, sessionID: sessionID)
            return RemiPaneAvailability(
                ack: inputs.ack,
                isConnected: inputs.isConnected,
                terminalBlock: inputs.terminalBlock,
                filesBlock: inputs.filesBlock
            )
        }

        func route(machineID: String, sessionID: String) -> RemiSessionPaneRoute {
            RemiSessionPaneRoute(
                machineID: machineID,
                sessionID: sessionID,
                routeGeneration: store.transcriptRouteGeneration(machineID: machineID, sessionID: sessionID)
            )
        }

        func deliver(_ event: RemiInboundEvent, from endpoint: MachineEndpoint) throws {
            let gen = try #require(store.connectionGenerations[endpoint])
            store.receive(event, from: endpoint, generation: gen)
        }

        func decodedTerminal() -> [TerminalViewMessage] {
            sentFrames.compactMap { try? TerminalViewMessage.decode($0) }
        }

        func cleanup() {
            store.stop()
            try? FileManager.default.removeItem(at: directory)
        }
    }

    @Test func storeSwitchBetweenTwoMachinesWithSameSessionIDClosesTerminalAndIsolatesImageAdmissions() throws {
        let harness = try MachineHarness()
        defer { harness.cleanup() }
        #expect(harness.machineA != harness.machineB)

        let routeA = harness.route(machineID: harness.machineA, sessionID: Self.sharedSession)
        let routeB = harness.route(machineID: harness.machineB, sessionID: Self.sharedSession)
        let availA = harness.availability(machineID: harness.machineA, sessionID: Self.sharedSession)
        let availB = harness.availability(machineID: harness.machineB, sessionID: Self.sharedSession)

        #expect(RemiSessionPaneRouter.offeredMacPanes(for: availA) == [.chat, .terminal])
        #expect(RemiSessionPaneRouter.offeredMacPanes(for: availB) == [.chat, .terminal])

        var router = RemiSessionPaneRouter()
        _ = router.synchronize(route: routeA, availability: availA)

        // Open terminal on machine A and receive a live snapshot.
        let openA = router.select(.terminal, route: routeA, availability: availA)
        #expect(openA.openTerminal == routeA)
        #expect(harness.store.openTerminal(machineID: routeA.machineID, sessionID: routeA.sessionID) == .started)
        guard case .open(let openMsgA)? = harness.decodedTerminal().last else {
            Issue.record("Expected open frame for machine A")
            return
        }
        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: Self.stamp, sessionId: Self.sharedSession)
        try harness.deliver(.terminalView(.opened(SessionTerminalOpened(
            header: header, requestId: openMsgA.header.id, viewId: Self.viewID, expiresAt: "2099-01-01T00:00:00.000Z"
        ))), from: harness.childA)
        guard case .read(let readMsgA)? = harness.decodedTerminal().last else {
            Issue.record("Expected read frame for machine A")
            return
        }
        try harness.deliver(.terminalView(.snapshot(SessionTerminalSnapshot(
            header: header, requestId: readMsgA.header.id, viewId: Self.viewID, revision: 1,
            columns: 40, rows: 1, lines: ["ALPHA_MAC_SCREEN"], cursor: nil
        ))), from: harness.childA)
        #expect(harness.store.terminalView(machineID: harness.machineA, sessionID: Self.sharedSession)?.screen?.lines == ["ALPHA_MAC_SCREEN"])

        // Begin image selection on machine A before switching to machine B.
        guard case .admitted(let tokenA) = harness.store.beginImageSelection(machineID: harness.machineA, sessionID: Self.sharedSession) else {
            Issue.record("Expected image admission on machine A")
            return
        }

        // Switch displayed session to machine B with the exact same session ID.
        let switchTransition = router.synchronize(route: routeB, availability: availB)
        #expect(switchTransition.leaveTerminal == routeA)
        #expect(switchTransition.discardPaneState)
        if let leaving = switchTransition.leaveTerminal {
            harness.store.leaveTerminal(machineID: leaving.machineID, sessionID: leaving.sessionID)
        }
        // Machine A's terminal sent close and cleared its screen.
        guard case .close(let closeA)? = harness.decodedTerminal().last else {
            Issue.record("Expected close frame for machine A")
            return
        }
        #expect(closeA.viewId == Self.viewID)
        #expect(harness.store.terminalView(machineID: harness.machineA, sessionID: Self.sharedSession)?.screen == nil)

        // Release stale token from machine A (as picker onChange/onDisappear does) and confirm machine B admits independently.
        #expect(!RemiSessionPaneRouter.targetsCurrentSession(
            machineID: harness.machineA, sessionID: Self.sharedSession, currentRoute: router.currentRoute
        ))
        harness.store.releaseImageAdmission(tokenA)

        guard case .admitted(let tokenB) = harness.store.beginImageSelection(machineID: harness.machineB, sessionID: Self.sharedSession) else {
            Issue.record("Expected independent image admission on machine B")
            return
        }
        #expect(tokenB != tokenA)
        harness.store.releaseImageAdmission(tokenB)

        // Open terminal on machine B and confirm it stays independent of machine A.
        let openB = router.select(.terminal, route: routeB, availability: availB)
        #expect(openB.openTerminal == routeB)
        #expect(harness.store.openTerminal(machineID: routeB.machineID, sessionID: routeB.sessionID) == .started)
        guard case .open(let openMsgB)? = harness.decodedTerminal().last else {
            Issue.record("Expected open frame for machine B")
            return
        }
        try harness.deliver(.terminalView(.opened(SessionTerminalOpened(
            header: header, requestId: openMsgB.header.id, viewId: Self.viewID, expiresAt: "2099-01-01T00:00:00.000Z"
        ))), from: harness.childB)
        guard case .read(let readMsgB)? = harness.decodedTerminal().last else {
            Issue.record("Expected read frame for machine B")
            return
        }
        try harness.deliver(.terminalView(.snapshot(SessionTerminalSnapshot(
            header: header, requestId: readMsgB.header.id, viewId: Self.viewID, revision: 1,
            columns: 40, rows: 1, lines: ["BETA_MAC_SCREEN"], cursor: nil
        ))), from: harness.childB)
        #expect(harness.store.terminalView(machineID: harness.machineB, sessionID: Self.sharedSession)?.screen?.lines == ["BETA_MAC_SCREEN"])
        #expect(harness.store.terminalView(machineID: harness.machineA, sessionID: Self.sharedSession)?.screen == nil)
    }
    #endif

    // MARK: - Mac Entitlement & Wiring Contracts

    @Test func macEntitlementsMatchJ11ReadOnlyScopeOnly() throws {
        let nativeRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let entitlements = try String(
            contentsOf: nativeRoot.appendingPathComponent("Mac/Remi.entitlements"),
            encoding: .utf8
        )
        #expect(entitlements.contains("<key>com.apple.security.app-sandbox</key>"))
        #expect(entitlements.contains("<key>com.apple.security.network.client</key>"))
        #expect(entitlements.contains("<key>com.apple.security.files.user-selected.read-only</key>"))
        #expect(!entitlements.contains("files.user-selected.read-write"))
        #expect(!entitlements.contains("files.downloads"))
        #expect(!entitlements.contains("temporary-exception"))
    }

    @Test func macViewsWireReadOnlyTerminalSecureProfilesAndSessionScopedImages() throws {
        let nativeRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let macDir = nativeRoot.appendingPathComponent("Mac", isDirectory: true)

        let terminalPane = try String(contentsOf: macDir.appendingPathComponent("MacSessionTerminalPane.swift"), encoding: .utf8)
        let sessionDetail = try String(contentsOf: macDir.appendingPathComponent("MacSessionDetail.swift"), encoding: .utf8)
        let liveRoot = try String(contentsOf: macDir.appendingPathComponent("MacLiveRootView.swift"), encoding: .utf8)
        let preferences = try String(contentsOf: macDir.appendingPathComponent("MacPreferencesView.swift"), encoding: .utf8)
        let imagePicker = try String(contentsOf: macDir.appendingPathComponent("MacImageAttachmentPicker.swift"), encoding: .utf8)

        // Read-only terminal pane: no PTY writes, no remote resize, Escape returns locally.
        #expect(terminalPane.contains("RemiTerminalScreenView"))
        #expect(terminalPane.contains(".focusable(false)"))
        #expect(terminalPane.contains(".keyboardShortcut(.cancelAction)"))
        #expect(!terminalPane.contains("user_input"))
        #expect(!terminalPane.contains("terminal_resize"))
        #expect(!terminalPane.contains("sendChat"))

        // Session detail wires shared router, terminal pane, and explicit image pickers.
        #expect(sessionDetail.contains("RemiSessionPaneRouter"))
        #expect(sessionDetail.contains("MacSessionTerminalPane"))
        #expect(sessionDetail.contains("macImageAttachmentPickers"))
        #expect(sessionDetail.contains("RemiImageAttachmentActions"))
        #expect(sessionDetail.contains("MacImageAttachmentPickerModifier.readPasteboardImage()"))

        // Live root wires N1 secure profile lifecycle, WSS add-machine form, and session-scoped pane/image bridges.
        #expect(liveRoot.contains("store.reconcileSecureProfiles(from: .shared)"))
        #expect(liveRoot.contains("store.persistSecureProfiles()"))
        #expect(liveRoot.contains("store.secureAddressConflict"))
        #expect(liveRoot.contains("store.retireImageAttachmentsForLifecycle()"))
        #expect(liveRoot.contains("$draft.secureTransport"))
        #expect(liveRoot.contains("isDisplayedSession(machineID: machineID, sessionID: sessionID)"))
        #expect(liveRoot.contains("store.paneAvailabilityInputs(machineID: machineID, sessionID: sessionID)"))
        #expect(liveRoot.contains("store.imageAttachmentBlock(machineID: machineID, sessionID: sessionID)"))

        // Preferences uses applicable connection preferences and persists secure profile removals.
        #expect(preferences.contains("machine.applicableConnectionPreferences"))
        #expect(preferences.contains("machine.allowsConnectionRetry"))
        #expect(preferences.contains("store.persistSecureProfiles()"))

        // Image picker captures admission token before reading bytes and bounds raw input.
        #expect(imagePicker.contains("attachment.onBeginSelection()"))
        #expect(imagePicker.contains("attachment.onRegisterProviderTask("))
        #expect(imagePicker.contains("RemiImageNormalizer.maxRawInputBytes"))
        #expect(imagePicker.contains("startAccessingSecurityScopedResource()"))
    }
}
