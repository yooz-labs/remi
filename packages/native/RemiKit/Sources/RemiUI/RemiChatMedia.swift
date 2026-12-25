import Network
import RemiKit
import SwiftUI
#if os(macOS)
import AppKit
#elseif os(iOS)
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
    enum Source: Equatable {
        case history(owner: UUID, refs: [String], position: Int)
        case own(presentationID: String, token: UUID)
    }

    let id = UUID()
    let source: Source
    let trigger: String

    var historyOwner: UUID? {
        if case .history(let owner, _, _) = source { return owner }
        return nil
    }

    var isOwn: Bool {
        if case .own = source { return true }
        return false
    }

    var historyRefs: [String] {
        if case .history(_, let refs, _) = source { return refs }
        return []
    }

    var historyPosition: Int {
        if case .history(_, _, let position) = source { return position }
        return 0
    }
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
    var openOwn: (String, String) -> Void = { _, _ in }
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

    func ownImage(_ presentationID: String) -> OwnSentImageState? {
        store.ownImage(presentationID: presentationID, session: key)
    }

    func ownPreview(_ presentationID: String) -> CGImage? {
        guard visible else { return nil }
        return store.ownImagePreview(presentationID: presentationID, session: key)
    }

    func requestOwnPreview(_ presentationID: String) {
        guard visible, !oneLine else { return }
        store.requestOwnImagePreview(presentationID: presentationID, session: key)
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

    private var ownViewerEpoch: UInt64 { store?.ownImageViewerEpoch ?? 0 }

    private var ownViewerRowValid: Bool {
        guard let store, let session, let selection,
              case .own(let presentationID, let token) = selection.source
        else { return false }
        let key = store.sessionKey(machineID: session.machineID, sessionID: session.sessionID)
        guard let state = store.ownImage(presentationID: presentationID, session: key) else {
            return false
        }
        if state.openToken == token { return true }
        // Keep the viewer open on a terminal decode failure so the user sees the unavailable
        // message instead of a silent close or permanent spinner; still close on eviction/removal.
        return state.phase == .failed
    }

    private var active: Bool { scenePhase == .active && !resigned }
    private var viewerIsOpen: Bool {
        guard active, let selection else { return false }
        switch selection.source {
        case .history(let selectionOwner, _, _): return selectionOwner == owner
        case .own: return ownViewerRowValid
        }
    }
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
                            if sideWidth != nil {
                                Rectangle().fill(.separator).frame(width: 1).allowsHitTesting(false)
                            }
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
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
                resigned = true
                concealOwnImages()
            }
            #elseif os(macOS)
            .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.sessionDidResignActiveNotification)) { _ in
                resigned = true
                concealOwnImages()
            }
            .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.sessionDidBecomeActiveNotification)) { _ in
                resigned = false
            }
            .onReceive(DistributedNotificationCenter.default().publisher(for: Notification.Name("com.apple.screenIsLocked"))) { _ in
                resigned = true
                concealOwnImages()
            }
            .onReceive(DistributedNotificationCenter.default().publisher(for: Notification.Name("com.apple.screenIsUnlocked"))) { _ in
                resigned = false
            }
            #endif
            .onAppear { enter(session) }
            .onChange(of: active) { _, isActive in
                if !isActive {
                    concealOwnImages()
                }
            }
            .onChange(of: session) { old, new in
                leave(old)
                enter(new)
            }
            .onChange(of: owner) { _, current in
                if let selection, let historyOwner = selection.historyOwner, historyOwner != current {
                    self.selection = nil
                    returnFocus = nil
                }
            }
            .onChange(of: ownViewerRowValid) { _, valid in
                if !valid, selection?.isOwn == true {
                    close(session, restoreFocus: false)
                }
            }
            .onChange(of: ownViewerEpoch) { _, _ in
                if selection?.isOwn == true {
                    selection = nil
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
                                    open: open, openOwn: openOwn, returnFocus: returnFocus)
    }

    private func open(_ items: [ChatMediaItemState], _ position: Int, _ trigger: String) {
        guard active, let owner, items.indices.contains(position) else { return }
        if let current = selection, current.isOwn {
            store?.releaseOwnImageViewerDisplay(forSelectionID: current.id)
        }
        returnFocus = nil
        show(RemiChatMediaSelection(source: .history(owner: owner, refs: items.map(\.ref), position: position),
                                    trigger: trigger))
    }

    private func openOwn(_ presentationID: String, _ trigger: String) {
        guard active, let store, let session else { return }
        let key = store.sessionKey(machineID: session.machineID, sessionID: session.sessionID)
        guard let state = store.ownImage(presentationID: presentationID, session: key),
              let token = state.openToken
        else { return }
        if let previousOwner = selection?.historyOwner,
           store.chatMedia(machineID: session.machineID, sessionID: session.sessionID)?.presentationID == previousOwner {
            store.setChatMediaDialogOpen(machineID: session.machineID, sessionID: session.sessionID, ref: nil)
        }
        returnFocus = nil
        selection = RemiChatMediaSelection(source: .own(presentationID: presentationID, token: token), trigger: trigger)
    }

    private func select(_ position: Int) {
        guard let selection, case .history(let selectionOwner, let refs, let current) = selection.source,
              refs.indices.contains(position), position != current
        else { return }
        show(RemiChatMediaSelection(source: .history(owner: selectionOwner, refs: refs, position: position),
                                    trigger: selection.trigger))
    }

    private func retry() {
        guard let selection, let context,
              case .history(let selectionOwner, let refs, let position) = selection.source,
              owner == selectionOwner
        else { return }
        context.retry(refs[position])
        show(RemiChatMediaSelection(source: .history(owner: selectionOwner, refs: refs, position: position),
                                    trigger: selection.trigger))
    }

    private func show(_ next: RemiChatMediaSelection) {
        guard let store, let session, active,
              case .history(let selectionOwner, let refs, let position) = next.source,
              owner == selectionOwner,
              store.chatMediaItem(machineID: session.machineID, sessionID: session.sessionID, ref: refs[position]) != nil
        else { return }
        selection = next
        store.setChatMediaDialogOpen(machineID: session.machineID, sessionID: session.sessionID, ref: refs[position])
    }

    private func concealOwnImages() {
        if let key = session {
            store?.cancelOwnImageStripDecodes(session: key)
        }
        if selection?.isOwn == true {
            selection = nil
            returnFocus = nil
            store?.releaseOwnImageViewerDisplay(forSelectionID: nil)
        }
    }

    private func close(_ key: MachineSessionKey?, restoreFocus: Bool) {
        guard let selection else { return }
        self.selection = nil
        switch selection.source {
        case .history(let selectionOwner, _, _):
            if let key, let store,
               store.chatMedia(machineID: key.machineID, sessionID: key.sessionID)?.presentationID == selectionOwner {
                store.setChatMediaDialogOpen(machineID: key.machineID, sessionID: key.sessionID, ref: nil)
            }
        case .own:
            store?.releaseOwnImageViewerDisplay(forSelectionID: selection.id)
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
