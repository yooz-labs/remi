import CoreGraphics
import Darwin
import Foundation
import ImageIO
import SwiftUI
import Testing
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#endif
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

    private static func makeMinimalImageData(type: UTType) throws -> Data {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let context = try #require(CGContext(
            data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 8,
            space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        context.setFillColor(red: 0.1, green: 0.6, blue: 0.4, alpha: 1.0)
        context.fill(CGRect(x: 0, y: 0, width: 2, height: 2))
        let image = try #require(context.makeImage())
        let buffer = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(
            buffer as CFMutableData, type.identifier as CFString, 1, nil
        ))
        CGImageDestinationAddImage(destination, image, nil)
        #expect(CGImageDestinationFinalize(destination))
        return buffer as Data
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

    @Test func terminalDisplayConcealsOnResignActiveHideWindowMiniaturizeOrNonActiveScenePhase() {
        #expect(!RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: false, hiddenOrBackgrounded: false, windowMiniaturized: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: true, hiddenOrBackgrounded: false, windowMiniaturized: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: false, hiddenOrBackgrounded: true, windowMiniaturized: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: false, hiddenOrBackgrounded: false, windowMiniaturized: true, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .inactive, resignedActive: false, hiddenOrBackgrounded: false, windowMiniaturized: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .background, resignedActive: false, hiddenOrBackgrounded: false, windowMiniaturized: false, runningForPreviews: false
        ))
        #expect(RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .active, resignedActive: false, hiddenOrBackgrounded: false, windowMiniaturized: true, runningForPreviews: true
        ))
        #expect(!RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: .inactive, resignedActive: false, hiddenOrBackgrounded: false, windowMiniaturized: false, runningForPreviews: true
        ))
    }

    #if canImport(AppKit)
    @Test func windowMiniaturizeObserverBlanksSynchronouslyOnWillMiniaturizeAndRestoresOnDeminiaturize() {
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 120),
            styleMask: [.titled, .miniaturizable],
            backing: .buffered,
            defer: true
        )
        let otherWindow = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 200, height: 120),
            styleMask: [.titled, .miniaturizable],
            backing: .buffered,
            defer: true
        )

        var transitions: [Bool] = []
        let coordinator = RemiMacWindowMiniaturizeObserver.Coordinator { miniaturized in
            transitions.append(miniaturized)
        }
        coordinator.attach(to: window)
        #expect(transitions == [false])

        // Notifications for an unrelated window must not affect this window's concealment.
        NotificationCenter.default.post(name: NSWindow.willMiniaturizeNotification, object: otherWindow)
        #expect(transitions == [false])

        // Minimizing the observed window sets concealed synchronously before Dock thumbnail capture.
        NotificationCenter.default.post(name: NSWindow.willMiniaturizeNotification, object: window)
        #expect(transitions == [false, true])

        NotificationCenter.default.post(name: NSWindow.didDeminiaturizeNotification, object: window)
        #expect(transitions == [false, true, false])

        coordinator.detach()
        NotificationCenter.default.post(name: NSWindow.willMiniaturizeNotification, object: window)
        #expect(transitions == [false, true, false])
    }
    #endif

    // MARK: - Bounded POSIX FD Image Reader & TIFF Rejection

    @Test func boundedFileReaderEnforcesRegularFileNoFollowSizeCapAndRejectsTIFF() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-bounded-reader-\(UUID())", isDirectory: true)
        try FileManager.default.createDirectory(
            at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700]
        )
        defer { try? FileManager.default.removeItem(at: dir) }

        let pngBytes = try Self.makeMinimalImageData(type: .png)
        let tiffBytes = try Self.makeMinimalImageData(type: .tiff)

        let pngURL = dir.appendingPathComponent("sample.png")
        try pngBytes.write(to: pngURL)

        // Regular PNG reads cleanly with container-verified type.
        let loaded = try RemiBoundedImageFileReader.readRegularFileBounded(
            url: pngURL,
            requireSecurityScope: false
        )
        #expect(loaded.contentType == .png)
        #expect(loaded.data == pngBytes)

        // Mandatory security-scope check refuses when scope acquisition fails (no fallback)
        // and balances release via defer when scope acquisition succeeds.
        var releasedWhenDenied = 0
        #expect(throws: RemiBoundedImageFileReader.Failure.accessDenied) {
            _ = try RemiBoundedImageFileReader.readRegularFileBounded(
                url: pngURL,
                requireSecurityScope: true,
                acquireSecurityScope: { _ in false },
                releaseSecurityScope: { _ in releasedWhenDenied += 1 }
            )
        }
        #expect(releasedWhenDenied == 0)

        var releasedWhenGranted = 0
        let scopedLoaded = try RemiBoundedImageFileReader.readRegularFileBounded(
            url: pngURL,
            requireSecurityScope: true,
            acquireSecurityScope: { _ in true },
            releaseSecurityScope: { _ in releasedWhenGranted += 1 }
        )
        #expect(scopedLoaded.contentType == .png)
        #expect(releasedWhenGranted == 1)

        // Size cap enforced via fstat before reading.
        #expect(throws: RemiImageNormalizer.Failure.tooLarge) {
            _ = try RemiBoundedImageFileReader.readRegularFileBounded(
                url: pngURL,
                requireSecurityScope: false,
                maxBytes: 16
            )
        }

        // Empty file rejected.
        let emptyURL = dir.appendingPathComponent("empty.png")
        try Data().write(to: emptyURL)
        #expect(throws: RemiImageNormalizer.Failure.empty) {
            _ = try RemiBoundedImageFileReader.readRegularFileBounded(
                url: emptyURL,
                requireSecurityScope: false
            )
        }

        // Symlink rejected via O_NOFOLLOW.
        let symlinkURL = dir.appendingPathComponent("link.png")
        try FileManager.default.createSymbolicLink(at: symlinkURL, withDestinationURL: pngURL)
        #expect(throws: RemiBoundedImageFileReader.Failure.notRegularFile) {
            _ = try RemiBoundedImageFileReader.readRegularFileBounded(
                url: symlinkURL,
                requireSecurityScope: false
            )
        }

        // Directory rejected via fstat S_IFREG.
        #expect(throws: RemiBoundedImageFileReader.Failure.notRegularFile) {
            _ = try RemiBoundedImageFileReader.readRegularFileBounded(
                url: dir,
                requireSecurityScope: false
            )
        }

        // FIFO rejected without blocking via O_NONBLOCK + fstat S_IFREG.
        let fifoURL = dir.appendingPathComponent("pipe.png")
        let mkfifoResult = fifoURL.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path else { return -1 }
            return Darwin.mkfifo(path, 0o600)
        }
        #expect(mkfifoResult == 0)
        #expect(throws: RemiBoundedImageFileReader.Failure.notRegularFile) {
            _ = try RemiBoundedImageFileReader.readRegularFileBounded(
                url: fifoURL,
                requireSecurityScope: false
            )
        }

        // TIFF cleanly rejected without raster decoding.
        let tiffURL = dir.appendingPathComponent("sample.tiff")
        try tiffBytes.write(to: tiffURL)
        #expect(throws: RemiBoundedImageFileReader.Failure.tiffUnsupported) {
            _ = try RemiBoundedImageFileReader.readRegularFileBounded(
                url: tiffURL,
                requireSecurityScope: false
            )
        }
    }

    // MARK: - Production Mac Coordinator, Multi-Window Viewers & Equal-ID Lifecycle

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
        let viewerRegistry = RemiMacTerminalViewerRegistry()
        var displayedGuard: RemiMacDisplayedSessionGuard
        var sentFrames: [String] = []
        var retiredStagingRoutes: [RemiSessionPaneRoute] = []
        var revokedPickerCount = 0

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
            self.displayedGuard = RemiMacDisplayedSessionGuard(
                showingBoard: false,
                showingInbox: false,
                selectedMachineID: idA,
                selectedSessionID: MacPaneRoutingTests.sharedSession
            )
            store.paneFrameSender = { [weak self] frame in
                self?.sentFrames.append(frame)
            }
        }

        func makeCoordinator() -> RemiMacPaneSessionCoordinator {
            RemiMacPaneSessionCoordinator(viewerRegistry: viewerRegistry)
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

        func isDisplayed(_ machineID: String, _ sessionID: String) -> Bool {
            displayedGuard.isDisplayed(machineID: machineID, sessionID: sessionID)
        }

        func synchronize(_ coordinator: RemiMacPaneSessionCoordinator, to route: RemiSessionPaneRoute) {
            let avail = availability(machineID: route.machineID, sessionID: route.sessionID)
            coordinator.synchronize(
                route: route,
                availability: avail,
                openTerminal: { [self] in
                    guard isDisplayed(route.machineID, route.sessionID) else {
                        return .blocked("This session is no longer active.")
                    }
                    return store.openTerminal(machineID: route.machineID, sessionID: route.sessionID)
                },
                leaveTerminal: { [self] leaving in
                    store.leaveTerminal(machineID: leaving.machineID, sessionID: leaving.sessionID)
                },
                releaseAdmission: { [self] token in
                    store.releaseImageAdmission(token)
                },
                imagePhase: { [self] target in
                    store.imageAttachment(machineID: target.machineID, sessionID: target.sessionID).phase
                },
                retireInFlightStaging: { [self] departing in
                    retiredStagingRoutes.append(departing)
                    Task { @MainActor in
                        await store.cancelImageAttachment(
                            machineID: departing.machineID,
                            sessionID: departing.sessionID
                        )
                    }
                },
                onRevokePresentedPickers: { [self] in
                    revokedPickerCount += 1
                }
            )
        }

        func selectPane(_ pane: RemiSessionPane, in coordinator: RemiMacPaneSessionCoordinator, route: RemiSessionPaneRoute) {
            let avail = availability(machineID: route.machineID, sessionID: route.sessionID)
            coordinator.selectPane(
                pane,
                route: route,
                availability: avail,
                openTerminal: { [self] in
                    guard isDisplayed(route.machineID, route.sessionID) else {
                        return .blocked("This session is no longer active.")
                    }
                    return store.openTerminal(machineID: route.machineID, sessionID: route.sessionID)
                },
                leaveTerminal: { [self] leaving in
                    store.leaveTerminal(machineID: leaving.machineID, sessionID: leaving.sessionID)
                }
            )
        }

        func leaveSession(_ coordinator: RemiMacPaneSessionCoordinator) {
            coordinator.leaveCurrentSession(
                leaveTerminal: { [self] leaving in
                    store.leaveTerminal(machineID: leaving.machineID, sessionID: leaving.sessionID)
                },
                releaseAdmission: { [self] token in
                    store.releaseImageAdmission(token)
                },
                imagePhase: { [self] target in
                    store.imageAttachment(machineID: target.machineID, sessionID: target.sessionID).phase
                },
                retireInFlightStaging: { [self] departing in
                    retiredStagingRoutes.append(departing)
                    Task { @MainActor in
                        await store.cancelImageAttachment(
                            machineID: departing.machineID,
                            sessionID: departing.sessionID
                        )
                    }
                },
                onRevokePresentedPickers: { [self] in
                    revokedPickerCount += 1
                }
            )
        }

        func beginGesture(
            _ kind: RemiMacImageGestureKind,
            in coordinator: RemiMacPaneSessionCoordinator,
            route: RemiSessionPaneRoute
        ) -> RemiMacImageGestureAdmissionResult {
            coordinator.beginImageGesture(
                kind: kind,
                route: route,
                isDisplayed: { [self] m, s in isDisplayed(m, s) },
                beginSelection: { [self] in
                    guard isDisplayed(route.machineID, route.sessionID) else {
                        return .blocked("This session is no longer active.")
                    }
                    return store.beginImageSelection(machineID: route.machineID, sessionID: route.sessionID)
                }
            )
        }

        func handoff(
            _ admission: RemiMacCapturedImageAdmission,
            in coordinator: RemiMacPaneSessionCoordinator,
            data: Data,
            contentType: UTType?
        ) async -> Bool {
            await coordinator.handoffImage(
                admission: admission,
                data: data,
                contentType: contentType,
                isDisplayed: { [self] m, s in isDisplayed(m, s) },
                releaseAdmission: { [self] token in
                    store.releaseImageAdmission(token)
                },
                stage: { [self] token, bytes, type in
                    guard isDisplayed(admission.route.machineID, admission.route.sessionID) else {
                        store.releaseImageAdmission(token)
                        return
                    }
                    await store.stageImage(admissionToken: token, data: bytes, sourceContentType: type)
                }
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

    @Test func productionCoordinatorSwitchBetweenTwoMachinesWithSameSessionIDBlocksLateProviderCompletion() async throws {
        let harness = try MachineHarness()
        defer { harness.cleanup() }
        #expect(harness.machineA != harness.machineB)

        let pngBytes = try Self.makeMinimalImageData(type: .png)
        let routeA = harness.route(machineID: harness.machineA, sessionID: Self.sharedSession)
        let routeB = harness.route(machineID: harness.machineB, sessionID: Self.sharedSession)

        let coordinator = harness.makeCoordinator()
        harness.synchronize(coordinator, to: routeA)

        // Open terminal on machine A through the production coordinator.
        harness.selectPane(.terminal, in: coordinator, route: routeA)
        #expect(coordinator.selectedPane == .terminal)
        #expect(harness.viewerRegistry.activeViewerCount(for: routeA.sessionKey) == 1)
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

        // Capture a gesture-time image admission on machine A (e.g. user opened File Picker / Paste)
        // and register a provider task before switching machines.
        guard case .admitted(let admissionA) = harness.beginGesture(.filePicker, in: coordinator, route: routeA) else {
            Issue.record("Expected gesture-time admission on machine A")
            return
        }
        let presentationA = try #require(admissionA.presentationID)
        let claimedA = try #require(coordinator.claimPendingPickerAdmission(
            presentationID: presentationA,
            kind: .filePicker,
            route: routeA
        ))
        #expect(claimedA == admissionA)
        let providerTaskA = Task<Void, Never> {
            try? await Task.sleep(for: .seconds(30))
        }
        coordinator.registerImageLoadTask(
            providerTaskA,
            for: admissionA,
            registerOnStore: { token, task in harness.store.registerImageProviderTask(task, for: token) },
            releaseAdmission: { token in harness.store.releaseImageAdmission(token) }
        )
        #expect(!providerTaskA.isCancelled)

        // Switch displayed session to machine B with the exact same session ID via the production transition handler.
        harness.displayedGuard = RemiMacDisplayedSessionGuard(
            showingBoard: false,
            showingInbox: false,
            selectedMachineID: harness.machineB,
            selectedSessionID: Self.sharedSession
        )
        harness.synchronize(coordinator, to: routeB)

        // Production transition closed machine A's terminal, cleared its screen, revoked presented
        // pickers, and synchronously cancelled machine A's provider task.
        guard case .close(let closeA)? = harness.decodedTerminal().last else {
            Issue.record("Expected close frame for machine A")
            return
        }
        #expect(closeA.viewId == Self.viewID)
        #expect(harness.store.terminalView(machineID: harness.machineA, sessionID: Self.sharedSession)?.screen == nil)
        #expect(harness.viewerRegistry.activeViewerCount(for: routeA.sessionKey) == 0)
        #expect(harness.revokedPickerCount == 1)
        #expect(providerTaskA.isCancelled)
        #expect(coordinator.activeAdmissionCount == 0)

        // Late provider completion from machine A MUST NOT stage on machine A or machine B.
        let lateHandedOff = await harness.handoff(admissionA, in: coordinator, data: pngBytes, contentType: .png)
        #expect(!lateHandedOff)
        #expect(harness.store.imageAttachment(machineID: harness.machineA, sessionID: Self.sharedSession).phase == .idle)
        #expect(harness.store.imageAttachment(machineID: harness.machineB, sessionID: Self.sharedSession).phase == .idle)

        // Positive control: a fresh gesture-time admission on displayed machine B succeeds and hands off.
        guard case .admitted(let admissionB) = harness.beginGesture(.paste, in: coordinator, route: routeB) else {
            Issue.record("Expected gesture-time admission on machine B")
            return
        }
        #expect(admissionB.token != admissionA.token)
        let handedOffB = await harness.handoff(admissionB, in: coordinator, data: pngBytes, contentType: .png)
        #expect(handedOffB)
        #expect(harness.store.imageAttachment(machineID: harness.machineA, sessionID: Self.sharedSession).phase == .idle)
        #expect(harness.store.imageAttachment(machineID: harness.machineB, sessionID: Self.sharedSession).phase != .idle)
    }

    @Test func productionLeaveSessionPathRevokesAdmissionsAndRetiresOnlyPreInsertionStaging() async {
        #expect(RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .preparing))
        #expect(RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .uploading(sentBytes: 10, totalBytes: 100)))
        #expect(RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .checking))

        // Already-handed-off insertion, send, and uncertainty states must be preserved on session leave.
        #expect(!RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .inserting(expiry: Self.stamp)))
        #expect(!RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .inserted(expiry: Self.stamp)))
        #expect(!RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .sendSubmitting(expiry: Self.stamp)))
        #expect(!RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .sendUncertain(expiry: Self.stamp)))
        #expect(!RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .uncertain(message: "check", expiry: Self.stamp)))
        #expect(!RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .staged(expiry: Self.stamp)))
        #expect(!RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: .idle))

        // Verify coordinator invokes retireInFlightStaging ONLY when THIS coordinator owns
        // an in-flight staging transfer and the phase is pre-insertion staging.
        let routeA = RemiSessionPaneRoute(machineID: "mA", sessionID: Self.sharedSession, routeGeneration: UUID())
        let coordinator = RemiMacPaneSessionCoordinator(viewerRegistry: RemiMacTerminalViewerRegistry())
        var retiredRoutes: [RemiSessionPaneRoute] = []
        var releasedTokens: [ImageAttachmentAdmissionToken] = []
        var pickerRevokes = 0

        coordinator.synchronize(
            route: routeA,
            availability: Self.terminalOnlyAvailability,
            openTerminal: { .started },
            leaveTerminal: { _ in },
            releaseAdmission: { releasedTokens.append($0) },
            imagePhase: { _ in .idle },
            retireInFlightStaging: { retiredRoutes.append($0) },
            onRevokePresentedPickers: { pickerRevokes += 1 }
        )

        let token = ImageAttachmentAdmissionToken()
        let gesture = coordinator.beginImageGesture(
            kind: .paste,
            route: routeA,
            isDisplayed: { _, _ in true },
            beginSelection: { .admitted(token) }
        )
        guard case .admitted(let admission) = gesture else {
            Issue.record("Expected paste gesture admission")
            return
        }

        var resumeStage: CheckedContinuation<Void, Never>?
        let handoffTask = Task { @MainActor in
            await coordinator.handoffImage(
                admission: admission,
                data: Data([1, 2, 3]),
                contentType: .png,
                isDisplayed: { _, _ in true },
                releaseAdmission: { releasedTokens.append($0) },
                stage: { _, _, _ in
                    await withCheckedContinuation { continuation in
                        resumeStage = continuation
                    }
                }
            )
        }
        await Task.yield()
        #expect(coordinator.ownsStagingTransfer(for: routeA.sessionKey))

        // Leaving while `.uploading` retires owned staging AND revokes the admission.
        coordinator.leaveCurrentSession(
            leaveTerminal: { _ in },
            releaseAdmission: { releasedTokens.append($0) },
            imagePhase: { _ in .uploading(sentBytes: 50, totalBytes: 100) },
            retireInFlightStaging: { retiredRoutes.append($0) },
            onRevokePresentedPickers: { pickerRevokes += 1 }
        )
        #expect(releasedTokens == [token])
        #expect(retiredRoutes == [routeA])
        #expect(pickerRevokes == 1)
        resumeStage?.resume()
        let completedWithoutRevocation = await handoffTask.value
        #expect(!completedWithoutRevocation)

        // Leaving while `.inserting` preserves insertion uncertainty and does NOT retire staging.
        retiredRoutes.removeAll()
        let token2 = ImageAttachmentAdmissionToken()
        guard case .admitted(let admission2) = coordinator.beginImageGesture(
            kind: .paste,
            route: routeA,
            isDisplayed: { _, _ in true },
            beginSelection: { .admitted(token2) }
        ) else {
            Issue.record("Expected second gesture admission")
            return
        }
        var resumeStage2: CheckedContinuation<Void, Never>?
        let handoffTask2 = Task { @MainActor in
            await coordinator.handoffImage(
                admission: admission2,
                data: Data([1, 2, 3]),
                contentType: .png,
                isDisplayed: { _, _ in true },
                releaseAdmission: { releasedTokens.append($0) },
                stage: { _, _, _ in
                    await withCheckedContinuation { continuation in
                        resumeStage2 = continuation
                    }
                }
            )
        }
        await Task.yield()
        coordinator.leaveCurrentSession(
            leaveTerminal: { _ in },
            releaseAdmission: { releasedTokens.append($0) },
            imagePhase: { _ in .inserting(expiry: Self.stamp) },
            retireInFlightStaging: { retiredRoutes.append($0) },
            onRevokePresentedPickers: { pickerRevokes += 1 }
        )
        #expect(retiredRoutes.isEmpty)
        resumeStage2?.resume()
        _ = await handoffTask2.value
    }

    @Test func leavingSessionDuringHandoffStageAwaitRevokesAdmissionBeforeUploadStarts() async throws {
        let harness = try MachineHarness()
        defer { harness.cleanup() }

        let pngBytes = try Self.makeMinimalImageData(type: .png)
        let routeA = harness.route(machineID: harness.machineA, sessionID: Self.sharedSession)
        let coordinator = harness.makeCoordinator()
        harness.synchronize(coordinator, to: routeA)

        guard case .admitted(let admission) = harness.beginGesture(.paste, in: coordinator, route: routeA) else {
            Issue.record("Expected paste admission on machine A")
            return
        }
        #expect(coordinator.activeAdmissionCount == 1)

        var resumePreInstallAwait: CheckedContinuation<Void, Never>?
        var releasedTokens: [ImageAttachmentAdmissionToken] = []
        let handoffTask = Task { @MainActor in
            await coordinator.handoffImage(
                admission: admission,
                data: pngBytes,
                contentType: .png,
                isDisplayed: { [harness] m, s in harness.isDisplayed(m, s) },
                releaseAdmission: { [harness] token in
                    releasedTokens.append(token)
                    harness.store.releaseImageAdmission(token)
                },
                stage: { [harness] token, data, type in
                    // Simulate `MachineImageAttachments.stageImage` awaiting cleanup before
                    // installing the runtime while `imagePhase` is still `.idle`.
                    await withCheckedContinuation { continuation in
                        resumePreInstallAwait = continuation
                    }
                    await harness.store.stageImage(admissionToken: token, data: data, sourceContentType: type)
                }
            )
        }
        await Task.yield()

        // Admission MUST remain registered and revocable in the coordinator during the stage await.
        #expect(coordinator.activeAdmissionCount == 1)
        #expect(harness.store.imageAttachment(machineID: harness.machineA, sessionID: Self.sharedSession).phase == .idle)

        // User leaves the session during the pre-install await.
        coordinator.leaveCurrentSession(
            leaveTerminal: { [harness] leaving in
                harness.store.leaveTerminal(machineID: leaving.machineID, sessionID: leaving.sessionID)
            },
            releaseAdmission: { [harness] token in
                releasedTokens.append(token)
                harness.store.releaseImageAdmission(token)
            },
            imagePhase: { [harness] target in
                harness.store.imageAttachment(machineID: target.machineID, sessionID: target.sessionID).phase
            },
            retireInFlightStaging: { [harness] departing in
                harness.retiredStagingRoutes.append(departing)
            },
            onRevokePresentedPickers: { [harness] in
                harness.revokedPickerCount += 1
            }
        )
        #expect(releasedTokens == [admission.token])
        #expect(coordinator.activeAdmissionCount == 0)

        // Once the pre-install await resumes, `stageImage` MUST NOT start an upload because its
        // admission token was revoked synchronously by `leaveCurrentSession`.
        resumePreInstallAwait?.resume()
        let completed = await handoffTask.value
        #expect(!completed)
        #expect(harness.store.imageAttachment(machineID: harness.machineA, sessionID: Self.sharedSession).phase == .idle)
    }

    @Test func pickerCallbacksBindStrictlyToPresentationIDAndCannotHijackOrDropNewerPresentation() throws {
        let routeA = RemiSessionPaneRoute(machineID: "mA", sessionID: Self.sharedSession, routeGeneration: UUID())
        let coordinator = RemiMacPaneSessionCoordinator(viewerRegistry: RemiMacTerminalViewerRegistry())
        coordinator.synchronize(
            route: routeA,
            availability: Self.terminalOnlyAvailability,
            openTerminal: { .started },
            leaveTerminal: { _ in },
            releaseAdmission: { _ in },
            imagePhase: { _ in .idle },
            retireInFlightStaging: { _ in },
            onRevokePresentedPickers: {}
        )

        // Open file picker presentation #1, then supersede with presentation #2.
        let presentation1 = UUID()
        let presentation2 = UUID()
        let token1 = ImageAttachmentAdmissionToken()
        let token2 = ImageAttachmentAdmissionToken()

        guard case .admitted(let admission1) = coordinator.beginImageGesture(
            kind: .filePicker,
            route: routeA,
            presentationID: presentation1,
            isDisplayed: { _, _ in true },
            beginSelection: { .admitted(token1) }
        ) else {
            Issue.record("Expected admission for presentation #1")
            return
        }
        #expect(admission1.presentationID == presentation1)

        guard case .admitted(let admission2) = coordinator.beginImageGesture(
            kind: .filePicker,
            route: routeA,
            presentationID: presentation2,
            isDisplayed: { _, _ in true },
            beginSelection: { .admitted(token2) }
        ) else {
            Issue.record("Expected admission for presentation #2")
            return
        }
        #expect(admission2.presentationID == presentation2)

        // Stale dismiss/cancel for presentation #1 MUST NOT drop presentation #2's admission.
        var released: [ImageAttachmentAdmissionToken] = []
        let droppedOld = coordinator.releaseUnclaimedPickerAdmission(
            presentationID: presentation1,
            kind: .filePicker,
            releaseAdmission: { released.append($0) }
        )
        #expect(!droppedOld)
        #expect(released.isEmpty)
        #expect(coordinator.activeAdmissionCount == 1)

        // Stale completion callback for presentation #1 MUST NOT hijack presentation #2's admission.
        let hijacked = coordinator.claimPendingPickerAdmission(
            presentationID: presentation1,
            kind: .filePicker,
            route: routeA
        )
        #expect(hijacked == nil)

        // Presentation #2's own completion claims presentation #2 cleanly.
        let claimed2 = coordinator.claimPendingPickerAdmission(
            presentationID: presentation2,
            kind: .filePicker,
            route: routeA
        )
        #expect(claimed2 == admission2)

        // Once claimed (`.loading`), cancelling presentation #2 does not drop the loading admission.
        let droppedAfterClaim = coordinator.releaseUnclaimedPickerAdmission(
            presentationID: presentation2,
            kind: .filePicker,
            releaseAdmission: { released.append($0) }
        )
        #expect(!droppedAfterClaim)
        #expect(released.isEmpty)

        // Positive control for PhotosPicker: exact presentationID dismiss releases an unclaimed admission.
        let photoPresentation = UUID()
        let photoToken = ImageAttachmentAdmissionToken()
        guard case .admitted = coordinator.beginImageGesture(
            kind: .photoPicker,
            route: routeA,
            presentationID: photoPresentation,
            isDisplayed: { _, _ in true },
            beginSelection: { .admitted(photoToken) }
        ) else {
            Issue.record("Expected photo picker admission")
            return
        }
        let droppedPhoto = coordinator.releaseUnclaimedPickerAdmission(
            presentationID: photoPresentation,
            kind: .photoPicker,
            releaseAdmission: { released.append($0) }
        )
        #expect(droppedPhoto)
        #expect(released == [photoToken])
        #expect(coordinator.activeAdmissionCount == 0)
    }

    @Test func departingWindowThatDidNotInitiateUploadDoesNotCancelOtherWindowsActiveUpload() async {
        let routeA = RemiSessionPaneRoute(machineID: "mA", sessionID: Self.sharedSession, routeGeneration: UUID())
        let registry = RemiMacTerminalViewerRegistry()
        let windowA = RemiMacPaneSessionCoordinator(viewerRegistry: registry)
        let windowB = RemiMacPaneSessionCoordinator(viewerRegistry: registry)

        var sharedPhase: ImageAttachmentState.Phase = .idle
        var retiredByWindow: [(String, RemiSessionPaneRoute)] = []

        func sync(_ coordinator: RemiMacPaneSessionCoordinator, label: String, to route: RemiSessionPaneRoute) {
            coordinator.synchronize(
                route: route,
                availability: Self.terminalOnlyAvailability,
                openTerminal: { .started },
                leaveTerminal: { _ in },
                releaseAdmission: { _ in },
                imagePhase: { _ in sharedPhase },
                retireInFlightStaging: { departing in
                    retiredByWindow.append((label, departing))
                    sharedPhase = .cancelled
                },
                onRevokePresentedPickers: {}
            )
        }

        sync(windowA, label: "A", to: routeA)
        sync(windowB, label: "B", to: routeA)

        // Window A initiates an image upload on the shared session.
        let tokenA = ImageAttachmentAdmissionToken()
        guard case .admitted(let admissionA) = windowA.beginImageGesture(
            kind: .paste,
            route: routeA,
            isDisplayed: { _, _ in true },
            beginSelection: { .admitted(tokenA) }
        ) else {
            Issue.record("Expected admission in Window A")
            return
        }

        var finishWindowAUpload: CheckedContinuation<Void, Never>?
        let uploadTaskA = Task { @MainActor in
            await windowA.handoffImage(
                admission: admissionA,
                data: Data([1, 2, 3]),
                contentType: .png,
                isDisplayed: { _, _ in true },
                releaseAdmission: { _ in },
                stage: { _, _, _ in
                    sharedPhase = .uploading(sentBytes: 40, totalBytes: 100)
                    await withCheckedContinuation { continuation in
                        finishWindowAUpload = continuation
                    }
                }
            )
        }
        await Task.yield()

        #expect(sharedPhase == .uploading(sentBytes: 40, totalBytes: 100))
        #expect(windowA.ownsStagingTransfer(for: routeA.sessionKey))
        #expect(!windowB.ownsStagingTransfer(for: routeA.sessionKey))

        // Window B leaves the session (e.g., closes or switches away): Window A's upload MUST stay active!
        windowB.leaveCurrentSession(
            leaveTerminal: { _ in },
            releaseAdmission: { _ in },
            imagePhase: { _ in sharedPhase },
            retireInFlightStaging: { departing in
                retiredByWindow.append(("B", departing))
                sharedPhase = .cancelled
            },
            onRevokePresentedPickers: {}
        )
        #expect(retiredByWindow.isEmpty)
        #expect(sharedPhase == .uploading(sentBytes: 40, totalBytes: 100))

        // Also switching Window B to a different session MUST NOT cancel Window A's upload.
        let routeOther = RemiSessionPaneRoute(machineID: "mA", sessionID: Self.otherSession, routeGeneration: UUID())
        sync(windowB, label: "B", to: routeOther)
        #expect(retiredByWindow.isEmpty)
        #expect(sharedPhase == .uploading(sentBytes: 40, totalBytes: 100))

        // When Window A (the owner) leaves while still `.uploading`, Window A DOES cancel its upload.
        windowA.leaveCurrentSession(
            leaveTerminal: { _ in },
            releaseAdmission: { _ in },
            imagePhase: { _ in sharedPhase },
            retireInFlightStaging: { departing in
                retiredByWindow.append(("A", departing))
                sharedPhase = .cancelled
            },
            onRevokePresentedPickers: {}
        )
        #expect(retiredByWindow.count == 1)
        #expect(retiredByWindow.first?.0 == "A")
        #expect(retiredByWindow.first?.1 == routeA)
        #expect(sharedPhase == .cancelled)

        finishWindowAUpload?.resume()
        _ = await uploadTaskA.value
        #expect(!windowA.ownsStagingTransfer(for: routeA.sessionKey))
    }

    @Test func staleRevisionForgetRecoversByReconcilingBeforePersisting() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("remi-stale-forget-\(UUID())", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: dir) }

        let secureStore = SecureDirectProfileStore(directory: dir)
        let keyA = Data(repeating: 11, count: 32).base64EncodedString()
        let keyB = Data(repeating: 22, count: 32).base64EncodedString()
        let endpointA = MachineEndpoint.secureDirect(host: "192.0.2.31", port: 28310, expectedPublicKey: keyA)
        let endpointB = MachineEndpoint.secureDirect(host: "192.0.2.32", port: 28320, expectedPublicKey: keyB)

        // Seed store A with endpointA and persist.
        let storeA = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "test", clientId: "mac-a")
        storeA.reconcileSecureProfiles(from: secureStore)
        storeA.ownedSuppressConnectionStart = true
        storeA.addMachine(endpointA, displayName: "Alpha")
        #expect(storeA.persistSecureProfiles())

        // A second writer (store B) loads the file, adds endpointB, and advances the file revision.
        let storeB = MachineStore(profiles: [], identity: ClientIdentity(), clientVersion: "test", clientId: "mac-b")
        storeB.reconcileSecureProfiles(from: secureStore)
        storeB.ownedSuppressConnectionStart = true
        storeB.addMachine(endpointB, displayName: "Beta")
        #expect(storeB.persistSecureProfiles())

        // Store A forgets endpointA on its stale revision: initial persist fails and marks unreconciled.
        #expect(storeA.removeMachine(endpointA))
        #expect(!storeA.persistSecureProfiles())
        #expect(!storeA.secureProfilesReconciled)
        #expect(storeA.secureProfileIssue != nil)

        // Calling persistSecureProfiles() directly without reconciling cannot recover.
        #expect(!storeA.persistSecureProfiles())

        // Recovery path (mirroring MacPreferencesView.retrySecureProfilePersistence): reconcile then persist.
        if !storeA.secureProfilesReconciled {
            storeA.reconcileSecureProfiles(from: secureStore)
        }
        #expect(storeA.secureProfilesReconciled)
        #expect(storeA.persistSecureProfiles())
        #expect(storeA.secureProfileIssue == nil)

        // Reloading from disk confirms endpointA stayed forgotten while endpointB was preserved.
        let snapshot = try secureStore.load()
        #expect(snapshot.profiles.map(\.endpoint.host) == ["192.0.2.32"])
    }

    @Test func multiWindowViewerRegistryClosesStoreTerminalOnlyWhenLastViewerLeaves() throws {
        let harness = try MachineHarness()
        defer { harness.cleanup() }

        let routeA = harness.route(machineID: harness.machineA, sessionID: Self.sharedSession)
        let window1 = harness.makeCoordinator()
        let window2 = harness.makeCoordinator()

        harness.synchronize(window1, to: routeA)
        harness.synchronize(window2, to: routeA)

        // Window 1 opens terminal and receives a live snapshot.
        harness.selectPane(.terminal, in: window1, route: routeA)
        #expect(harness.viewerRegistry.activeViewerCount(for: routeA.sessionKey) == 1)
        guard case .open(let openMsg)? = harness.decodedTerminal().last else {
            Issue.record("Expected open frame for Window 1")
            return
        }
        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: Self.stamp, sessionId: Self.sharedSession)
        try harness.deliver(.terminalView(.opened(SessionTerminalOpened(
            header: header, requestId: openMsg.header.id, viewId: Self.viewID, expiresAt: "2099-01-01T00:00:00.000Z"
        ))), from: harness.childA)
        guard case .read(let readMsg)? = harness.decodedTerminal().last else {
            Issue.record("Expected read frame for Window 1")
            return
        }
        try harness.deliver(.terminalView(.snapshot(SessionTerminalSnapshot(
            header: header, requestId: readMsg.header.id, viewId: Self.viewID, revision: 1,
            columns: 40, rows: 1, lines: ["SHARED_TERMINAL_SCREEN"], cursor: nil
        ))), from: harness.childA)
        #expect(harness.store.terminalView(machineID: harness.machineA, sessionID: Self.sharedSession)?.screen?.lines == ["SHARED_TERMINAL_SCREEN"])

        // Window 2 opens the same session's terminal.
        harness.selectPane(.terminal, in: window2, route: routeA)
        #expect(harness.viewerRegistry.activeViewerCount(for: routeA.sessionKey) == 2)
        let frameCountBeforeWindow1Leaves = harness.sentFrames.count

        // Window 1 leaves terminal (e.g., returns to Chat or closes window): Window 2's terminal MUST stay open.
        harness.leaveSession(window1)
        #expect(harness.viewerRegistry.activeViewerCount(for: routeA.sessionKey) == 1)
        #expect(harness.sentFrames.count == frameCountBeforeWindow1Leaves)
        #expect(harness.store.terminalView(machineID: harness.machineA, sessionID: Self.sharedSession)?.screen?.lines == ["SHARED_TERMINAL_SCREEN"])

        // Window 2 leaves terminal (last viewer): NOW close frame is sent and screen is cleared.
        harness.leaveSession(window2)
        #expect(harness.viewerRegistry.activeViewerCount(for: routeA.sessionKey) == 0)
        guard case .close(let closeMsg)? = harness.decodedTerminal().last else {
            Issue.record("Expected close frame once the last window viewer leaves")
            return
        }
        #expect(closeMsg.viewId == Self.viewID)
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

    @Test func macViewsWireCoordinatorViewerRegistrySendControllerAndBoundedImagePaths() throws {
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

        // Session detail wires production coordinator, hoisted send controller, and gesture-time image entry.
        #expect(sessionDetail.contains("RemiMacPaneSessionCoordinator(viewerRegistry: .shared)"))
        #expect(sessionDetail.contains("RemiSessionSendController()"))
        #expect(sessionDetail.contains("sendController: sendController"))
        #expect(sessionDetail.contains("MacSessionTerminalPane"))
        #expect(sessionDetail.contains("macImageAttachmentPickers"))
        #expect(sessionDetail.contains("MacImageAttachmentPickerModifier.beginPhotoPicker"))
        #expect(sessionDetail.contains("MacImageAttachmentPickerModifier.beginFilePicker"))
        #expect(sessionDetail.contains("MacImageAttachmentPickerModifier.beginPasteImage"))

        // Live root wires N1 secure profile lifecycle, displayed-session guard, and session-scoped cleanup.
        #expect(liveRoot.contains("store.reconcileSecureProfiles(from: .shared)"))
        #expect(liveRoot.contains("store.persistSecureProfiles()"))
        #expect(liveRoot.contains("store.secureAddressConflict"))
        #expect(liveRoot.contains("store.retireImageAttachmentsForLifecycle()"))
        #expect(liveRoot.contains("$draft.secureTransport"))
        #expect(liveRoot.contains("RemiMacDisplayedSessionGuard"))
        #expect(liveRoot.contains("store.paneAvailabilityInputs(machineID: machineID, sessionID: sessionID)"))
        #expect(liveRoot.contains("store.imageAttachmentBlock(machineID: machineID, sessionID: sessionID)"))
        #expect(liveRoot.contains("onRetireInFlightStaging"))

        // Preferences uses applicable connection preferences and surfaces failed secure-profile Forget outside detail.
        #expect(preferences.contains("machine.applicableConnectionPreferences"))
        #expect(preferences.contains("machine.allowsConnectionRetry"))
        #expect(preferences.contains("if store.persistSecureProfiles()"))
        #expect(preferences.contains("store.reconcileSecureProfiles(from: .shared)"))
        #expect(preferences.contains("securePersistenceFailure"))
        #expect(preferences.contains("Retry Save"))
        #expect(preferences.contains("Reload & Retry Save"))

        // Image picker uses FileRepresentation, bounded POSIX FD reader, synchronous drop load, presentationID binding, and no NSBitmapImageRep/fileURL/Task.yield fallback.
        #expect(imagePicker.contains("BoundedPhotoFileTransfer"))
        #expect(imagePicker.contains("FileRepresentation(importedContentType:"))
        #expect(imagePicker.contains("RemiBoundedImageFileReader.readRegularFileBounded"))
        #expect(imagePicker.contains("SynchronousDropLoadBridge"))
        #expect(imagePicker.contains("provider.loadFileRepresentation(forTypeIdentifier:"))
        #expect(imagePicker.contains("RemiImagePastePolicy.inspectMacPasteboard"))
        #expect(imagePicker.contains("coordinator.beginImageGesture"))
        #expect(imagePicker.contains("coordinator.handoffImage"))
        #expect(imagePicker.contains("presentationID: presentationID"))
        #expect(imagePicker.contains("onCancellation:"))
        #expect(!imagePicker.contains("Task.yield()"))
        #expect(!imagePicker.contains("NSBitmapImageRep"))
        #expect(!imagePicker.contains("loadGrantedDropFileURL"))
        #expect(!imagePicker.contains("loadTransferable(type: Data.self)"))
    }
}
