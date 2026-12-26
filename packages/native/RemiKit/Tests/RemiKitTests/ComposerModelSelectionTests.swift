import Foundation
import Testing
@testable import RemiKit
@testable import RemiPush
@testable import RemiUI
#if os(macOS)
import AppKit
import SwiftUI
#endif

@MainActor @Suite(.serialized)
struct ComposerModelSelectionTests {
    private let session = "00112233-4455-7677-8899-aabbccddeeff"
    private let selection = ComposerModelSelection(model: "gpt-probe-b")

    private func header() -> WireHeader {
        .init(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(), sessionId: session)
    }

    @Test func selectedFramesUseStrictPairedFields() throws {
        let submit = ComposerFrame.request(.init(header: header(), sequence: 1,
            binding: .init(harness: "agy", harnessSessionID: "root"), content: "first\nsecond",
            modelSelection: selection))
        let raw = try submit.encode()
        guard case .request(let request) = try ComposerFrame.decode(Data(raw.utf8)) else {
            Issue.record("Expected a composer request")
            return
        }
        #expect(request.modelSelection == selection)
        for invalid in [
            #""model":"one","model":"two""#,
            #""model":"one","effort":null"#,
            #""model":"one","profile":"different""#,
        ] {
            #expect(throws: WireFrameError.self) {
                try ComposerFrame.decode(Data(raw.replacingOccurrences(of: #""model":"gpt-probe-b""#, with: invalid).utf8))
            }
        }
        let accepted = ComposerResult(header: header(), sequence: 1, requestID: request.header.id,
                                      outcome: .accepted(.started, turnID: nil), observedModelSelection: selection)
        let receipt = try ComposerFrame.result(accepted).encode()
        guard case .result(let result) = try ComposerFrame.decode(Data(receipt.utf8)) else {
            Issue.record("Expected a composer result")
            return
        }
        #expect(result.observedModelSelection == selection)
        #expect(throws: WireFrameError.self) {
            try ComposerFrame.decode(Data(receipt.replacingOccurrences(of: #""started""#, with: #""pty_submitted""#).utf8))
        }
    }

    @Test func onlyTheMatchingRequestAndLiveSocketCanConfirm() throws {
        let socket = UUID()
        let controller = UnifiedComposerController(socket: socket)
        var observations: [ComposerModelSelection] = []
        let binding = ComposerBinding(harness: "agy", harnessSessionID: "root")
        for mode in ["absent", "wrong-model", "matching", "plain"] {
            var request: ComposerRequest?
            #expect(controller.submit("Message", sessionID: session, binding: binding,
                modelSelection: mode == "plain" ? nil : selection, observed: { observations.append($0) }) {
                    request = $0
                    return true
                } send: { _ in .handedOff } settled: { _ in } == nil)
            let submission = try #require(request)
            let model = mode == "absent" ? nil : mode == "wrong-model" ? .init(model: "other") : selection
            let result = ComposerResult(header: header(), sequence: submission.sequence, requestID: submission.header.id,
                                        outcome: .accepted(.started, turnID: nil), observedModelSelection: model)
            let before = observations
            controller.receive(result, socket: UUID())
            #expect(observations == before)
            controller.receive(result, socket: socket)
        }
        #expect(observations == [selection])
    }

    private func ack(sessionID: String?, mode: String?, caps: [String]) throws -> HelloAckMessage {
        var payload = try #require(JSONSerialization.jsonObject(
            with: FixtureConformanceTests.fixture("hello_ack")) as? [String: Any])
        payload["sessionId"] = sessionID
        payload["capabilities"] = caps
        payload["composerModelSelection"] = mode
        payload["machine"] = nil
        payload["attachState"] = sessionID == nil ? nil : "attached"
        payload["harness"] = sessionID == nil ? nil : "agy"
        payload["harnessSessionId"] = sessionID == nil ? nil : "root"
        payload["composer"] = sessionID == nil ? nil : ["input": true, "attachments": false]
        return try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: payload))
    }

    @Test func mixedVersionsAndDetachedSocketsCannotNegotiateSelection() throws {
        let caps = ["unified_composer", "session_controls"]
        let hub = try ack(sessionID: nil, mode: "relay", caps: caps)
        let oldHub = try ack(sessionID: nil, mode: nil, caps: caps)
        let child = try ack(sessionID: session, mode: "message", caps: ["unified_composer"])
        let oldChild = try ack(sessionID: session, mode: nil, caps: ["unified_composer"])
        let versions: [(HelloAckMessage, ComposerModelSelectionMode?)] = [(hub, .message), (oldHub, nil)]
        for (parent, wanted) in versions {
            var paths = ComposerPaths(route: .relay, hub: HubSupportAck(parent))
            paths.note(HubSupportAck(child), for: session)
            #expect(paths.modelSelection(for: session, attachment: ComposerAttachment(child)) == wanted)
            #expect(paths.modelSelection(for: session, attachment: ComposerAttachment(oldChild)) == nil)
        }
        var direct = ComposerPaths(route: .direct, hub: nil)
        direct.note(HubSupportAck(child), for: session)
        #expect(direct.modelSelection(for: session, attachment: ComposerAttachment(child)) == .message)
        var lost = ComposerAttachment(child)
        lost.update(from: nil)
        #expect(direct.modelSelection(for: session, attachment: lost) == nil)
    }

    private func attachedStore() throws -> (MachineStore, MachineSessionKey, ComposerModelTarget, UnifiedComposerController) {
        let key = ClientIdentity().publicKeyRaw
        let pin = try RelayMachinePin(relayURL: "wss://relay.example.test", machinePublicKey: RelayCrypto.b64(key))
        let endpoint = MachineEndpoint(host: "relay.example.test", port: 443, relayPin: pin)
        let store = MachineStore(endpoints: [endpoint], identity: ClientIdentity(), clientVersion: "S5", clientId: "fixture")
        store.ownedSuppressConnectionStart = true
        store.start()
        let generation = try #require(store.connectionGenerations[endpoint])
        let hub = try ack(sessionID: nil, mode: "relay", caps: [
            "unified_composer", "session_controls", "session_profiles", "profile_status", "profile_usage",
        ])
        let child = try ack(sessionID: session, mode: "message", caps: ["unified_composer"])
        let socket = UUID()
        store.receive(.hello(hub, authorityPublicKey: key), from: endpoint, generation: generation)
        let machine = try #require(store.machines.first?.id)
        store.receive(.composerAdmission(socket: socket, hub: HubSupportAck(hub)), from: endpoint, generation: generation)
        store.receive(.composerAttachment(sessionID: session, ComposerAttachment(child), socket: socket),
                      from: endpoint, generation: generation)
        let draftKey = MachineSessionKey(machineID: machine, sessionID: session)
        store.routeBySession[draftKey] = endpoint
        let target = try #require(store.composerModelTarget(machineID: machine, sessionID: session))
        let controller = try #require(store.composerRoutes[endpoint]?.controller)
        return (store, draftKey, target, controller)
    }

    @Test func secondSendReturnsConfirmedChoiceToPendingUntilTheNextReceipt() throws {
        let (store, key, target, controller) = try attachedStore()
        defer { store.stop() }
        let draft = store.drafts[key]
        draft.modelChoice = ComposerDraftModelChoice(target: target, selection: selection, label: "Probe B")

        for sequence in 1...2 {
            let text = "Message \(sequence)"
            draft.text = text
            let intent = try #require(draft.beginSend(text))
            if sequence == 2 { #expect(intent.modelChoice?.state == .confirmed) }
            #expect(store.startComposerSend(intent, image: nil) { _ in } == nil)
            #expect(draft.modelChoice?.state == .pending)
            let row = try #require(store.outgoingMessages(machineID: key.machineID, sessionID: session)
                .first { $0.content == text })
            controller.receive(ComposerResult(header: header(), sequence: UInt32(sequence), requestID: row.id,
                outcome: .accepted(.started, turnID: nil), observedModelSelection: selection), socket: controller.socket)
            #expect(draft.modelChoice?.state == .confirmed)
            draft.endSend(intent, taken: true)
        }
    }

    #if os(macOS)
    @Test func offscreenModelAndPickerStates() async throws {
        let (store, draftKey, target, _) = try attachedStore()
        defer { store.stop() }
        let machine = draftKey.machineID
        let badge = RemiSessionProfileBadge(evidence: .init(capable: true, sharesNondefault: false, profile: nil))
        let summary = RemiSessionSummary(id: session, machineID: machine, machineName: "Fixture",
            name: "Session", harness: "agy", project: "Test", status: .idle, profileBadge: badge)
        let usage = try #require(RemiSessionProfileUsage(store: store, session: summary))
        var usageRequestID: String?
        store.profileFrameSender = { data in
            usageRequestID = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["id"] as? String
            return .handedOff
        }
        store.requestProfileUsage(machineID: machine)
        let usageFrame = try FixtureConformanceTests.edited("profile_usage_response", [
            "requestId": try #require(usageRequestID),
        ])
        let usageEvent = try #require(RemiInboundEvent.decodeProfileUsage(type: "profile_usage_response", from: usageFrame))
        store.receive(usageEvent, from: target.catalogRoute.endpoint, generation: target.catalogRoute.generation)
        #expect(!store.lastKnownProfileUsage(machineID: machine).isEmpty)
        store.profileFrameSender = nil
        let actions = RemiComposerModelActions(store: store, machineID: machine, sessionID: session, newSession: {})
        let draft = store.drafts[draftKey]
        draft.text = "Check the next message."
        let states = ["reported", "pending", "confirmed", "claude", "unreported", "picker", "refused", "uncertain"]
        let sizes: [(String, CGFloat, DynamicTypeSize)] = [
            ("phone", 390, .large), ("phone-largest", 390, .accessibility5),
            ("ipad", 820, .large), ("mac", 780, .large),
        ]
        let reported = SessionControls(model: .init(id: "gpt-probe-a", label: "Probe A"))
        for (device, width, dynamicType) in sizes {
            for scheme in [ColorScheme.light, .dark] {
                for state in states {
                    let choiceState: ComposerDraftModelChoice.State? = switch state {
                    case "pending": .pending
                    case "confirmed": .confirmed
                    case "refused": .unavailable
                    case "uncertain": .unconfirmed
                    default: nil
                    }
                    draft.modelChoice = choiceState.map {
                        ComposerDraftModelChoice(target: target, selection: selection, label: "Probe B", state: $0)
                    }
                    let active = state != "claude" && state != "unreported"
                    let controls: SessionControls? = state == "unreported" ? nil : state == "claude"
                        ? .init(model: .init(id: "Claude Sonnet")) : reported
                    let content = VStack {
                        RemiSessionModelHeader(controls: controls)
                        RemiSessionInteractionBar(
                            draft: draft, state: .liveMain(promptWaiting: false),
                            imageAttachment: RemiImageAttachmentActions(state: .idle, onChooseFile: {}, onClearStatus: { _ in }),
                            controls: controls,
                            modelActions: active ? actions : nil, onSend: { _ in true }, onInterrupt: nil)
                    }
                    .environment(\.dynamicTypeSize, dynamicType)
                    let models = [
                        SessionModelChoice(id: "gpt-probe-a", label: "Probe A", efforts: [], defaultEffort: nil, isDefault: false),
                        SessionModelChoice(id: "gpt-probe-b", label: "Probe B", efforts: [], defaultEffort: nil, isDefault: false),
                    ]
                    let picker = RemiComposerModelPicker(profileLabel: target.profileLabel, usage: usage, choices: .listed(models),
                                                        selected: selection, close: {}, newSession: {}) { _, _ in }
                    let scene = state == "picker" ? AnyView(picker) : AnyView(content)
                    let height: CGFloat = state == "picker" ? 430 : 180
                    let view = RenderedView(scene, size: CGSize(width: width, height: height), scheme: scheme)
                    defer { view.close() }
                    try await view.settle()
                    if state == "picker" {
                        #expect(view.element("New session on another profile") != nil)
                        let profile = try #require(view.element("Profile · \(target.profileLabel)"))
                        #expect(profile.role == "AXButton")
                        #expect(profile.hint == "Opens profile usage")
                        #expect(profile.isEnabled)
                        #expect(view.shows("Probe B"))
                    } else {
                        let send = try #require(view.element("Send message"))
                        let attachmentControl = view.elements.first { $0.role == "AXMenuButton" && $0.text == "Attachments" }
                        let accessibility = view.elements.map { "\($0.role): \($0.text)" }
                        let attach = try #require(attachmentControl, "Missing attachment menu in \(accessibility)")
                        #expect(!send.frame.isEmpty && !attach.frame.isEmpty)
                        #expect(!send.frame.intersects(attach.frame))
                        let chip = view.element("Choose model")
                        if active {
                            let chip = try #require(chip)
                            let value = switch state {
                            case "pending": "Next: Probe B"
                            case "confirmed": "Probe B"
                            case "refused": "Reselect: Probe B"
                            case "uncertain": "Unconfirmed: Probe B"
                            default: "Probe A"
                            }
                            #expect(chip.value == value)
                            #expect(!chip.frame.intersects(send.frame))
                            #expect(view.shows("Model Probe A"))
                        } else {
                            #expect(chip == nil)
                            if state == "unreported" {
                                #expect(view.elements.filter { $0.text == "Model unreported" }.count == 1)
                            } else {
                                #expect(view.elements.filter { $0.text == "Model Claude Sonnet" }.count >= 2)
                            }
                        }
                    }
                    if let output = ProcessInfo.processInfo.environment["REMI_S5_NATIVE_RENDER"] {
                        let png = try snapshot(scene, width: width, height: height, scheme: scheme, dynamicType: dynamicType)
                        let theme = scheme == .light ? "light" : "dark"
                        try png.write(to: URL(fileURLWithPath: output).appendingPathComponent("\(device)-\(theme)-\(state).png"))
                    }
                }
            }
        }
    }
    @Test func stagedModelKeepsSessionDefaultUnselectedWithoutAListedMatch() async throws {
        for choices: SessionChoicesState in [.loading(requestID: "fixture"), .unavailable, .signedOut, .notOffered, .listed([])] {
            for staged in [true, false] {
                let picker = RemiComposerModelPicker(profileLabel: "Workshop", usage: nil, choices: choices,
                    selected: staged ? selection : nil, close: {}, newSession: {}) { _, _ in }
                let view = RenderedView(picker, size: CGSize(width: 390, height: 430))
                defer { view.close() }
                try await view.settle()
                let option = try #require(view.element("Use session model, Send without a model choice"))
                #expect(option.isSelected == !staged)
            }
        }
    }

    @Test func oversizedLeadingRowKeepsSendSeparate() async throws {
        let size = CGSize(width: 180, height: 160)
        let scene = RemiComposer(text: .constant("Message"), promptWaiting: false,
                                 onSend: {}, onInterrupt: nil, controlsBelowField: true) {
            Button("Wide model chip") {}
                .frame(maxWidth: 300)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Wide model chip")
        }
        let view = RenderedView(scene, size: size)
        defer { view.close() }
        try await view.settle()
        let chip = try #require(view.elements.first { $0.text == "Wide model chip" })
        let send = try #require(view.element("Send message"))
        #expect(chip.frame.maxX <= send.frame.minX)
    }

    private func snapshot(_ scene: AnyView, width: CGFloat, height: CGFloat, scheme: ColorScheme,
                          dynamicType: DynamicTypeSize) throws -> Data {
        let bounds = CGRect(x: 0, y: 0, width: width, height: height)
        let host = NSHostingView(rootView: scene.frame(width: width, height: height)
            .background(scheme == .dark ? Color.black : Color.white)
            .environment(\.colorScheme, scheme)
            .environment(\.dynamicTypeSize, dynamicType)
            .environment(\.remiOpaqueSurfaces, true))
        let window = NSWindow(contentRect: bounds, styleMask: [.borderless], backing: .buffered, defer: false)
        window.setFrameOrigin(CGPoint(x: -12_000, y: -12_000))
        window.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
        window.contentView = host
        host.frame = bounds
        defer {
            #expect(!window.isVisible)
            window.contentView = nil
        }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.12))
        let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(width),
            pixelsHigh: Int(height), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
            isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        let context = try #require(NSGraphicsContext(bitmapImageRep: bitmap))
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        NSGraphicsContext.current = context
        host.displayIgnoringOpacity(bounds, in: context)
        let corner = try #require(bitmap.colorAt(x: 0, y: 0))
        #expect(corner.alphaComponent > 0.9, "The offscreen AppKit render must have an opaque background")
        return try #require(bitmap.representation(using: .png, properties: [:]))
    }
    #endif
}
