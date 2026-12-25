import Network
import RemiKit
import SwiftUI
#if os(iOS)
import UIKit
#endif

public struct RemiChatMediaSetting: View {
    @AppStorage("remi.chat-media.one-line") private var oneLine = false

    public init() {}

    public var body: some View {
        Picker("Images in chat", selection: $oneLine) {
            Text("Small previews").tag(false)
            Text("One line").tag(true)
        }
    }
}

public extension View {
    /// Apply only to a session screen that owns the transcript, never to a Board tile.
    func remiChatMedia(
        store: MachineStore?, session: MachineSessionKey?, showing: Bool, allowsSideViewer: Bool = true
    ) -> some View {
        modifier(RemiChatMediaScreen(store: store, session: showing ? session : nil, allowsSideViewer: allowsSideViewer))
    }
}

struct RemiChatMediaSelection: Equatable, Identifiable {
    let id = UUID()
    let owner: UUID
    let refs: [String]
    let position: Int
    let trigger: String

    var ref: String { refs[position] }
}

@MainActor
struct RemiChatMediaContext {
    let store: MachineStore
    let key: MachineSessionKey
    let owner: UUID?
    let oneLine: Bool
    let visible: Bool
    let automatic: Bool
    let open: ([ChatMediaItemState], Int, String) -> Void
    let returnFocus: String?

    var snapshot: SessionChatMediaSnapshot? {
        store.chatMedia(machineID: key.machineID, sessionID: key.sessionID)
    }

    func preview(_ ref: String) -> CGImage? {
        guard visible, snapshot?.presentationID == owner else { return nil }
        return store.chatMediaPreview(machineID: key.machineID, sessionID: key.sessionID, ref: ref)
    }

    func setVisible(_ ref: String, _ shown: Bool) {
        guard snapshot?.presentationID == owner else { return }
        store.setChatMediaVisible(machineID: key.machineID, sessionID: key.sessionID, ref: ref, visible: shown)
    }

    func retry(_ ref: String) {
        guard visible, snapshot?.presentationID == owner else { return }
        store.loadChatMediaNow(machineID: key.machineID, sessionID: key.sessionID, ref: ref, retry: true)
    }
}

extension EnvironmentValues {
    @Entry var remiChatMedia: RemiChatMediaContext? = nil
}

struct RemiChatMediaScreen: ViewModifier {
    let store: MachineStore?
    let session: MachineSessionKey?
    var allowsSideViewer = true
    var oneLineOverride: Bool? = nil
    var constrainedUpdates: @MainActor () -> AsyncStream<Bool> = Self.networkConstraints

    @AppStorage("remi.chat-media.one-line") private var oneLine = false
    @Environment(\.scenePhase) private var scenePhase
    @State private var constrained = true
    @State private var resigned = false
    @State private var width: CGFloat = 0
    @State private var selection: RemiChatMediaSelection?
    @State private var returnFocus: String?

    private var owner: UUID? {
        guard let store, let session else { return nil }
        return store.chatMedia(machineID: session.machineID, sessionID: session.sessionID)?.presentationID
    }

    private var active: Bool { scenePhase == .active && !resigned }
    private var viewerIsOpen: Bool { active && selection?.owner == owner && selection != nil }
    private var sideWidth: CGFloat? { allowsSideViewer && width >= 900 ? width * 0.48 : nil }
    private var modal: Bool { viewerIsOpen && sideWidth == nil }

    func body(content: Content) -> some View {
        content
            .environment(\.remiChatMedia, context)
            .disabled(modal)
            .accessibilityHidden(modal)
            .padding(.trailing, viewerIsOpen ? sideWidth ?? 0 : 0)
            .overlay(alignment: .trailing) {
                if viewerIsOpen, let selection, let context {
                    RemiChatMediaViewer(context: context, selection: selection, select: select,
                                        retry: retry, close: { close(session, restoreFocus: true) }, modal: modal)
                        .frame(width: sideWidth)
                        .overlay(alignment: .leading) {
                            if sideWidth != nil { Divider().allowsHitTesting(false) }
                        }
                }
            }
            .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
            #if os(iOS)
            .toolbarVisibility(modal ? .hidden : .automatic, for: .navigationBar)
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
                resigned = true
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
                resigned = false
            }
            #endif
            .onAppear { enter(session) }
            .onChange(of: session) { old, new in
                leave(old)
                enter(new)
            }
            .onChange(of: owner) { _, current in
                if let selection, selection.owner != current {
                    self.selection = nil
                    returnFocus = nil
                }
            }
            .onDisappear { leave(session) }
            .task(id: session) {
                guard store != nil, session != nil else { return }
                for await next in constrainedUpdates() {
                    guard !Task.isCancelled else { break }
                    constrained = next
                }
            }
    }

    static func networkConstraints() -> AsyncStream<Bool> {
        AsyncStream(bufferingPolicy: .bufferingNewest(1)) { updates in
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { path in
                updates.yield(path.status != .satisfied || path.isConstrained)
            }
            updates.onTermination = { _ in monitor.cancel() }
            monitor.start(queue: .main)
        }
    }

    private var context: RemiChatMediaContext? {
        guard let store, let session else { return nil }
        let oneLine = oneLineOverride ?? self.oneLine
        let key = store.sessionKey(machineID: session.machineID, sessionID: session.sessionID)
        return RemiChatMediaContext(store: store, key: key, owner: owner, oneLine: oneLine, visible: active,
                                    automatic: active && !oneLine && !constrained,
                                    open: open, returnFocus: returnFocus)
    }

    private func open(_ items: [ChatMediaItemState], _ position: Int, _ trigger: String) {
        guard active, let owner, items.indices.contains(position) else { return }
        returnFocus = nil
        show(RemiChatMediaSelection(owner: owner, refs: items.map(\.ref), position: position, trigger: trigger))
    }

    private func select(_ position: Int) {
        guard let selection, selection.refs.indices.contains(position), position != selection.position else { return }
        show(RemiChatMediaSelection(owner: selection.owner, refs: selection.refs,
                                    position: position, trigger: selection.trigger))
    }

    private func retry() {
        guard let selection, let context, owner == selection.owner else { return }
        context.retry(selection.ref)
        show(RemiChatMediaSelection(owner: selection.owner, refs: selection.refs,
                                    position: selection.position, trigger: selection.trigger))
    }

    private func show(_ next: RemiChatMediaSelection) {
        guard let store, let session, active, owner == next.owner,
              store.chatMediaItem(machineID: session.machineID, sessionID: session.sessionID, ref: next.ref) != nil
        else { return }
        selection = next
        store.setChatMediaDialogOpen(machineID: session.machineID, sessionID: session.sessionID, ref: next.ref)
    }

    private func close(_ key: MachineSessionKey?, restoreFocus: Bool) {
        guard let selection else { return }
        self.selection = nil
        if let key, let store,
           store.chatMedia(machineID: key.machineID, sessionID: key.sessionID)?.presentationID == selection.owner {
            store.setChatMediaDialogOpen(machineID: key.machineID, sessionID: key.sessionID, ref: nil)
        }
        returnFocus = restoreFocus ? selection.trigger : nil
    }

    private func enter(_ key: MachineSessionKey?) {
        guard let key, let store else { return }
        store.enterChatMediaSession(machineID: key.machineID, sessionID: key.sessionID)
        store.ensureTranscript(machineID: key.machineID, sessionId: key.sessionID)
    }

    private func leave(_ key: MachineSessionKey?) {
        close(key, restoreFocus: false)
        if let key { store?.leaveChatMediaSession(machineID: key.machineID, sessionID: key.sessionID) }
    }
}
