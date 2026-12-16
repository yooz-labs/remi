import AppKit
import RemiKit
import RemiUI
import SwiftUI

struct MacFirstRunView: View {
    let store: MachineStore
    let localDiscovery: MacThisMacDiscovery
    let onAddMachine: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Connect to Remi")
                    .font(.largeTitle.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                MacThisMacCard(store: store, discovery: localDiscovery)
                    .padding(16)
                    .background(.regularMaterial, in: .rect(cornerRadius: 16))
                Button("Add machine by address", systemImage: "plus", action: onAddMachine)
            }
            .frame(maxWidth: 520, alignment: .leading)
            .padding(32)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center, for: .alignment)
    }
}

@MainActor
@Observable
final class MacThisMacDiscovery {
    private(set) var responder: LocalHubResponder?
    private(set) var isScanning = false
    private(set) var hasScanned = false
    private var inFlight: Task<LocalHubResponder?, Never>?
    private var pairingWatch: Task<Void, Never>?
    var openMachineID: String?
    var reviewMachineID: String?

    func scan() async {
        if let inFlight {
            _ = await inFlight.value
            return
        }
        isScanning = true
        let task = Task { await LocalHubProbe.scan() }
        inFlight = task
        responder = await task.value
        inFlight = nil
        hasScanned = true
        isScanning = false
    }

    /// Only the main window observes `persistableProfiles`, and a pairing started from the menu bar
    /// or Settings can be admitted after that window closed. This object lives as long as the app,
    /// so it saves the admitted profile itself (#1942 review).
    func persistWhenAdmitted(_ attemptID: UUID, in store: MachineStore) {
        pairingWatch?.cancel()
        pairingWatch = Task { @MainActor in
            for await phase in Observations({ @MainActor in store.pairingAttempt(id: attemptID)?.phase }) {
                guard let phase else { return }
                guard phase.isTerminal else { continue }
                if case .admitted = phase {
                    MachineConfigurationStore.shared.saveProfiles(store.persistableProfiles)
                }
                return
            }
        }
    }

    func scanWhileVisible() async {
        while !Task.isCancelled {
            await scan()
            do { try await Task.sleep(for: .seconds(30)) }
            catch { return }
        }
    }
}

struct MacThisMacCard: View {
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    @State private var showingPairing = false
    let store: MachineStore
    let discovery: MacThisMacDiscovery
    var onForget: ((String) -> Void)?

    var body: some View {
        let match = discovery.responder.map(store.localHubMatch) ?? .unsaved
        let presentation = RemiThisMacPresentation.resolve(discovery.responder,
            match: match, appFingerprint: store.publicIdentity.fingerprint)
        MacThisMacCardContent(presentation: presentation, scanning: discovery.isScanning,
            initialScan: !discovery.hasScanned) { action in
            perform(action, match: match)
        }
        .background(MacThisMacVisibility(discovery: discovery))
        .sheet(isPresented: $showingPairing) {
            MacAddMachineSheet(
                pairingOnly: true,
                pairingAttempts: store.pairingAttempts,
                publicIdentity: store.publicIdentity,
                onCancelPairing: store.cancelPairing
            ) { request in
                guard case .pairing(let payload, let label) = request else { return nil }
                let attemptID = store.beginPairing(payload, label: label)
                discovery.persistWhenAdmitted(attemptID, in: store)
                return attemptID
            }
        }
    }

    private func perform(_ action: RemiThisMacPresentation.Action, match: LocalHubMatch) {
        switch action {
        case .check:
            if case .saved(let id, .waitingForApproval, _) = match,
               let machine = store.machine(withIdentifier: id) {
                store.retryApproval(for: machine.endpoint)
            }
            Task { await discovery.scan() }
        case .add:
            guard let responder = discovery.responder, store.addThisMac(responder) else { return }
            persist()
            if case .saved(let id, _, _) = store.localHubMatch(responder) { open(id) }
        case .connectMoved:
            guard let responder = discovery.responder, store.connectToMovedLocalHub(responder) else { return }
            persist()
            if case .moved(let id, _) = match { open(id) }
        case .forget:
            guard case .changed(let id, _) = match else { return }
            if let onForget { onForget(id) }
            else {
                discovery.reviewMachineID = id
                openSettings()
                NSApp.activate()
            }
        case .pastePairingLink:
            showingPairing = true
        case .open:
            if case .saved(let id, _, _) = match { open(id) }
        }
    }

    private func open(_ machineID: String) {
        discovery.openMachineID = machineID
        openWindow(id: "main")
        NSApp.activate()
    }

    private func persist() {
        MachineConfigurationStore.shared.saveProfiles(store.persistableProfiles)
    }
}

/// Menu-bar popovers and minimized windows can keep their SwiftUI content alive.
private struct MacThisMacVisibility: NSViewRepresentable {
    let discovery: MacThisMacDiscovery

    func makeNSView(context: Context) -> VisibilityView { VisibilityView(discovery: discovery) }
    func updateNSView(_ view: VisibilityView, context: Context) {}
    static func dismantleNSView(_ view: VisibilityView, coordinator: ()) { view.stop() }

    @MainActor final class VisibilityView: NSView {
        private let discovery: MacThisMacDiscovery
        private var scanTask: Task<Void, Never>?

        init(discovery: MacThisMacDiscovery) {
            self.discovery = discovery
            super.init(frame: .zero)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("Use init(discovery:)") }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            stop()
            if let window {
                NotificationCenter.default.addObserver(self, selector: #selector(updateVisibility),
                    name: NSWindow.didChangeOcclusionStateNotification, object: window)
            }
            updateVisibility()
        }

        override func viewDidHide() { super.viewDidHide(); updateVisibility() }
        override func viewDidUnhide() { super.viewDidUnhide(); updateVisibility() }

        func stop() {
            NotificationCenter.default.removeObserver(self)
            scanTask?.cancel()
            scanTask = nil
        }

        @objc private func updateVisibility() {
            guard window?.occlusionState.contains(.visible) == true, !isHiddenOrHasHiddenAncestor else {
                scanTask?.cancel()
                scanTask = nil
                return
            }
            guard scanTask == nil else { return }
            scanTask = Task { [discovery] in await discovery.scanWhileVisible() }
        }
    }
}

private struct MacThisMacCardContent: View {
    let presentation: RemiThisMacPresentation
    var scanning = false
    var initialScan = false
    let perform: (RemiThisMacPresentation.Action) -> Void
    @State private var copied: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("This Mac", systemImage: "desktopcomputer")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .accessibilityAddTraits(.isHeader)
            if initialScan {
                ProgressView("Checking This Mac…")
                    .controlSize(.small)
            } else {
                Text(presentation.title).font(.headline)
                if presentation.warning {
                    Label(presentation.detail, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.orange)
                        .font(.callout)
                } else {
                    Text(presentation.detail).font(.callout).foregroundStyle(.secondary)
                }
                ForEach(presentation.commands, id: \.self) { command in
                    HStack(alignment: .firstTextBaseline) {
                        Text(command).font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button(copied == command ? "Copied" : "Copy") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(command, forType: .string)
                            copied = command
                        }
                        .accessibilityLabel("Copy \(command)")
                    }
                }
                ViewThatFits(in: .horizontal) {
                    HStack { actionButtons }
                    VStack(alignment: .leading) { actionButtons }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var actionButtons: some View {
        ForEach(presentation.actions, id: \.self) { action in
            Button(action.rawValue) { perform(action) }
                .disabled(scanning && action == .check)
        }
    }
}

#if DEBUG
private struct MacThisMacStatesPreview: View {
    private let fingerprint = "0011223344556677"

    var body: some View {
        let responder = LocalHubResponder(port: 18790, authRequired: true, fingerprint: fingerprint)
        let facts = try? JSONDecoder().decode(LocalHubStatus.self,
            from: Data(#"{"hubVersion":"0.7.4-dev.1","autostart":"installed"}"#.utf8))
        ScrollView {
            LazyVGrid(columns: [.init(.fixed(345)), .init(.fixed(345))], alignment: .leading, spacing: 12) {
                card(nil, .unsaved)
                card(responder, .unsaved)
                card(responder, .saved(machineID: "preview", status: .waitingForApproval(fingerprint: fingerprint), admission: nil))
                card(responder, .saved(machineID: "preview", status: .connected,
                    admission: .hub(support: .supported, facts: facts)))
                card(responder, .changed(machineID: "preview", savedFingerprint: "8899aabbccddeeff"))
                card(responder, .moved(machineID: "preview", allowsLocalConnection: true))
                card(responder, .saved(machineID: "preview", status: .connected,
                    admission: .hub(support: HubSupport.check(.init(protocolVersion: .number(42))), facts: nil)))
                card(.init(port: 18790, authRequired: false, fingerprint: nil), .unsaved)
                card(responder, .saved(machineID: "preview", status: .connected, admission: .standalone))
                card(responder, .saved(machineID: "preview", status: .connected, admission: .hub(support: .supported, facts: nil)))
            }
            .padding(16)
        }
        .frame(width: 740, height: 820)
    }

    private func card(_ responder: LocalHubResponder?, _ match: LocalHubMatch) -> some View {
        MacThisMacCardContent(presentation: .resolve(responder, match: match, appFingerprint: "1122334455667788")) { _ in }
            .padding(12)
            .background(.regularMaterial, in: .rect(cornerRadius: 12))
    }
}

#Preview("This Mac · Light") {
    MacThisMacStatesPreview().preferredColorScheme(.light)
}

#Preview("This Mac · Dark") {
    MacThisMacStatesPreview().preferredColorScheme(.dark)
}
#endif
