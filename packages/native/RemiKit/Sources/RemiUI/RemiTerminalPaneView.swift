import RemiKit
import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// What the terminal's place needs from the app: the store's words about one session, and the steps
/// that a reason offers.
@MainActor
public struct RemiSessionTerminal {
    let machineName: String
    /// Read inside the pane, so that a new picture redraws the pane and nothing around it.
    let pane: () -> TerminalPane
    let open: (UUID) -> Void
    let leave: (UUID) -> Void
    let tick: () -> Void
    let history: () -> TerminalHistoryDisplay?
    let historyIntent: (Bool) -> Void
    let act: (TerminalReason.Action) -> Void
    let inputState: () -> TerminalInputState
    let setTemporarilyUnlocked: (Bool) -> Void
    let sendInput: (Data) -> Bool

    public init(machineName: String, pane: @escaping () -> TerminalPane, open: @escaping (UUID) -> Void = { _ in },
                leave: @escaping (UUID) -> Void = { _ in }, tick: @escaping () -> Void = {},
                act: @escaping (TerminalReason.Action) -> Void = { _ in },
                history: @escaping () -> TerminalHistoryDisplay? = { nil },
                historyIntent: @escaping (Bool) -> Void = { _ in },
                inputState: @escaping () -> TerminalInputState = { TerminalInputState() },
                setTemporarilyUnlocked: @escaping (Bool) -> Void = { _ in },
                sendInput: @escaping (Data) -> Bool = { _ in false }) {
        self.machineName = machineName
        self.pane = pane
        self.open = open
        self.leave = leave
        self.tick = tick
        self.act = act
        self.history = history
        self.historyIntent = historyIntent
        self.inputState = inputState
        self.setTemporarilyUnlocked = setTemporarilyUnlocked
        self.sendInput = sendInput
    }

    /// `onPairRelay` shows the app's own way to pair a computer over the relay.
    public init(store: MachineStore, machineID: String, sessionID: String, onPairRelay: @escaping () -> Void) {
        let endpoint = { store.machine(withIdentifier: machineID)?.endpoint }
        self.init(
            machineName: store.machine(withIdentifier: machineID)?.displayName ?? "this computer",
            pane: { store.terminalPane(machineID: machineID, sessionID: sessionID) },
            open: { store.openTerminal(machineID: machineID, sessionID: sessionID, viewer: $0) },
            leave: { store.leaveTerminal(machineID: machineID, sessionID: sessionID, viewer: $0) },
            tick: { store.tickPanes() },
            act: { action in
                switch action {
                case .reconnect: if let endpoint = endpoint() { store.retryConnection(for: endpoint) }
                case .checkApproval: if let endpoint = endpoint() { store.retryApproval(for: endpoint) }
                case .allowRelay: if let endpoint = endpoint() { store.setConnectionPreference(.automatic, for: endpoint) }
                case .useTailscale: if let endpoint = endpoint() { store.setConnectionPreference(.tailscaleOnly, for: endpoint) }
                case .pairRelay: onPairRelay()
                case .copySetting: RemiClipboard.copy(TerminalReason.setting)
                // The pane asks again, and the session screen goes to Chat.
                case .tryAgain, .openChat: break
                }
            },
            history: { store.terminalHistory(machineID: machineID, sessionID: sessionID) },
            historyIntent: { store.terminalHistoryIntent(machineID: machineID, sessionID: sessionID, earlier: $0) },
            inputState: { store.terminalInputState(machineID: machineID, sessionID: sessionID) },
            setTemporarilyUnlocked: { store.setTerminalTemporarilyUnlocked($0, machineID: machineID, sessionID: sessionID) },
            sendInput: { store.sendTerminalInput($0, machineID: machineID, sessionID: sessionID) })
    }

    /// For a screen without a store, as in a preview.
    public static let none = RemiSessionTerminal(machineName: "this computer", pane: { .reason(.unavailable) })
}

@MainActor enum RemiClipboard {
    static func copy(_ text: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #elseif canImport(AppKit)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #endif
    }
}

/// The terminal's place in a session: the picture, or one reason with one step.
///
/// It asks for pictures only while it is on screen and the app is in front. In the app switcher, behind
/// another app, hidden or in the Dock it shows nothing and its view is closed (`shouldConcealDisplay`).
public struct RemiTerminalPaneView: View {
    let terminal: RemiSessionTerminal
    let onOpenChat: () -> Void

    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(RemiTerminalInputPreference.key) private var globalInputEnabled = RemiTerminalInputPreference.defaultValue
    @State private var viewer = UUID()
    @State private var appResignedActive = false
    @State private var appHidden = false
    @State private var windowMiniaturized = false
    @State private var terminalFocused = false

    public init(terminal: RemiSessionTerminal, onOpenChat: @escaping () -> Void) {
        self.terminal = terminal
        self.onOpenChat = onOpenChat
    }

    private var isConcealed: Bool {
        RemiTerminalScreenView.shouldConcealDisplay(
            scenePhase: scenePhase, resignedActive: appResignedActive,
            hiddenOrBackgrounded: appHidden, windowMiniaturized: windowMiniaturized)
    }

    public var body: some View {
        let pane = terminal.pane()
        let inputState = terminal.inputState()
        let isLivePicture: Bool = if case .picture(_, staleSince: nil) = pane { true } else { false }
        let canUseInput = inputState.supportsInput && !isConcealed && isLivePicture
        let inputActive = canUseInput && (globalInputEnabled || inputState.temporarilyUnlocked)

        paneBody(pane: pane, inputState: inputState, canUseInput: canUseInput, inputActive: inputActive)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .task(id: isConcealed) {
                guard !isConcealed else { return terminal.leave(viewer) }
                terminal.open(viewer)
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(100))
                    terminal.tick()
                }
            }
            .onChange(of: isConcealed) { _, concealed in
                if concealed {
                    terminalFocused = false
                    terminal.setTemporarilyUnlocked(false)
                }
            }
            .onChange(of: inputActive) { _, active in
                if !active { terminalFocused = false }
            }
            .onDisappear {
                terminalFocused = false
                terminal.setTemporarilyUnlocked(false)
                terminal.leave(viewer)
            }
            #if os(macOS)
            .remiEscapeForTerminalInput(inputActive && terminalFocused) {
                _ = terminal.sendInput(RemiTerminalKeyEncoder.SpecialKey.escape.bytes)
            }
            #endif
            #if canImport(UIKit)
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
                appResignedActive = true
            }
            .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
                appResignedActive = false
            }
            #elseif canImport(AppKit)
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.willResignActiveNotification)) { _ in
                appResignedActive = true
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
                appResignedActive = false
                appHidden = false
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.willHideNotification)) { _ in
                appHidden = true
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in
                appHidden = false
            }
            .background(
                RemiMacWindowMiniaturizeObserver { windowMiniaturized = $0 }
                    .frame(width: 0, height: 0)
                    .allowsHitTesting(false)
            )
            #endif
    }

    @ViewBuilder
    private func paneBody(
        pane: TerminalPane,
        inputState: TerminalInputState,
        canUseInput: Bool,
        inputActive: Bool
    ) -> some View {
        if isConcealed {
            Color.clear.accessibilityElement().accessibilityLabel("Terminal hidden")
        } else {
            RemiTerminalPaneContent(
                pane: pane,
                machineName: terminal.machineName,
                act: act,
                history: terminal.history(),
                historyIntent: terminal.historyIntent,
                inputState: inputState,
                globalInputEnabled: globalInputEnabled,
                canUseInput: canUseInput,
                inputActive: inputActive,
                setTemporarilyUnlocked: terminal.setTemporarilyUnlocked,
                sendInput: terminal.sendInput,
                onFocusChanged: { terminalFocused = $0 }
            )
        }
    }

    private func act(_ action: TerminalReason.Action) {
        terminal.act(action)
        switch action {
        case .openChat: onOpenChat()
        case .tryAgain, .reconnect, .checkApproval, .allowRelay, .useTailscale: terminal.open(viewer)
        case .copySetting, .pairRelay: break
        }
    }
}

/// The place itself, without the clock. One line on top in every state, so that nothing below it moves
/// when the picture comes, stops or comes back.
struct RemiTerminalPaneContent: View {
    let pane: TerminalPane
    let machineName: String
    let act: (TerminalReason.Action) -> Void
    var history: TerminalHistoryDisplay? = nil
    var historyIntent: (Bool) -> Void = { _ in }
    var inputState: TerminalInputState = TerminalInputState()
    var globalInputEnabled: Bool = false
    var canUseInput: Bool = false
    var inputActive: Bool = false
    var setTemporarilyUnlocked: (Bool) -> Void = { _ in }
    var sendInput: (Data) -> Bool = { _ in false }
    var onFocusChanged: (Bool) -> Void = { _ in }

    #if os(macOS)
    @FocusState private var macInputFocused: Bool
    #elseif os(iOS)
    @State private var iosKeyboardFocused = false
    #endif
    @State private var focusOnActivation = false

    static let cautionCopy =
        "Live terminal input enabled. Keystrokes go directly to the terminal and bypass chat guards."

    var body: some View {
        switch pane {
        case .opening:
            openingBody
        case .picture(let snapshot, let staleSince):
            pictureBody(snapshot: snapshot, staleSince: staleSince)
        case .reason(let reason):
            RemiTerminalReasonView(reason: reason, machineName: machineName, act: act)
        }
    }

    @ViewBuilder
    private var openingBody: some View {
        VStack(alignment: .leading, spacing: 0) {
            caption("View only")
            HStack(spacing: RemiTheme.Spacing.xs) {
                ProgressView().controlSize(.small)
                Text("Opening the terminal")
            }
            .font(.subheadline)
            .foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    @ViewBuilder
    private func pictureBody(snapshot: SessionTerminalSnapshot, staleSince: Date?) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            headerRow(snapshot: snapshot, staleSince: staleSince)
            if inputActive {
                cautionBanner
            } else if staleSince == nil, let notice = inputState.notice, !notice.isEmpty {
                Text(verbatim: notice)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, RemiTheme.Spacing.m)
                    .padding(.bottom, RemiTheme.Spacing.xs)
            }
            terminalScreenContainer(snapshot: snapshot, staleSince: staleSince)
            if inputActive {
                specialKeysBar
            }
        }
        #if os(macOS)
        .onChange(of: macInputFocused) { _, focused in
            onFocusChanged(focused)
        }
        .onChange(of: inputActive) { _, active in
            if active && focusOnActivation {
                focusOnActivation = false
                macInputFocused = true
                onFocusChanged(true)
            } else if !active {
                focusOnActivation = false
                macInputFocused = false
                onFocusChanged(false)
            }
        }
        #elseif os(iOS)
        .background(
            RemiTerminalInputSink(isActive: inputActive, isFocused: $iosKeyboardFocused) { bytes in
                _ = sendInput(bytes)
            }
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
        )
        .onChange(of: iosKeyboardFocused) { _, focused in
            onFocusChanged(focused)
        }
        .onChange(of: inputActive) { _, active in
            if active && focusOnActivation {
                focusOnActivation = false
                iosKeyboardFocused = true
                onFocusChanged(true)
            } else if !active {
                focusOnActivation = false
                iosKeyboardFocused = false
                onFocusChanged(false)
            }
        }
        #endif
    }

    @ViewBuilder
    private func headerRow(snapshot: SessionTerminalSnapshot, staleSince: Date?) -> some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            if let staleSince {
                TimelineView(.periodic(from: staleSince, by: 1)) { context in
                    caption(Self.age(since: staleSince, now: context.date))
                }
            } else if inputActive {
                caption("Interactive · \(snapshot.columns) × \(snapshot.rows)", short: "Interactive", systemImage: "keyboard")
            } else {
                caption("View only · \(snapshot.columns) × \(snapshot.rows)", short: "View only")
            }
            if canUseInput && !globalInputEnabled && !inputState.temporarilyUnlocked {
                Spacer(minLength: RemiTheme.Spacing.xs)
                Button("Enable input") {
                    focusOnActivation = true
                    setTemporarilyUnlocked(true)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .accessibilityLabel("Enable terminal input for this session")
                .padding(.trailing, RemiTheme.Spacing.m)
            }
        }
    }

    @ViewBuilder
    private var cautionBanner: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .center, spacing: RemiTheme.Spacing.s) {
                    cautionBannerMessage
                    Spacer(minLength: RemiTheme.Spacing.xs)
                    cautionBannerTrailing
                }
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    cautionBannerMessage
                    cautionBannerTrailing
                }
            }
            if let notice = inputState.notice, !notice.isEmpty {
                Text(verbatim: notice)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, RemiTheme.Spacing.s)
        .padding(.vertical, RemiTheme.Spacing.xs)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.16), in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
        .overlay(
            RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                .stroke(Color.orange.opacity(0.45), lineWidth: 1)
        )
        .padding(.horizontal, RemiTheme.Spacing.m)
        .padding(.bottom, RemiTheme.Spacing.xs)
    }

    @ViewBuilder
    private var cautionBannerMessage: some View {
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(RemiTheme.Color.caution)
                .accessibilityHidden(true)
            Text(verbatim: Self.cautionCopy)
                .font(.footnote)
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private var cautionBannerTrailing: some View {
        if !globalInputEnabled && inputState.temporarilyUnlocked {
            Button("Lock") {
                resignInputFocus()
                setTemporarilyUnlocked(false)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityLabel("Lock terminal to read-only")
        } else if globalInputEnabled {
            Text("Always on in Preferences")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.primary)
                .padding(.horizontal, RemiTheme.Spacing.xs)
                .padding(.vertical, 3)
                .background(Color.orange.opacity(0.22), in: Capsule())
        }
    }

    @ViewBuilder
    private func terminalScreenContainer(snapshot: SessionTerminalSnapshot, staleSince: Date?) -> some View {
        let screen = RemiTerminalScreenView(
            snapshot: snapshot,
            history: history,
            historyIntent: historyIntent,
            inputActive: inputActive,
            onTapToFocus: { requestInputFocus() }
        )
        .opacity(staleSince == nil ? 1 : 0.5)

        #if os(macOS)
        screen
            .focusable(inputActive)
            .focused($macInputFocused)
            .onKeyPress(phases: [.down, .repeat]) { press in
                handleMacKeyPress(press)
            }
        #else
        screen
        #endif
    }

    @ViewBuilder
    private var specialKeysBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: RemiTheme.Spacing.xs) {
                ForEach(RemiTerminalKeyEncoder.SpecialKey.barKeys) { key in
                    specialKeyButton(key)
                }
                #if os(iOS)
                Button {
                    iosKeyboardFocused.toggle()
                } label: {
                    Image(systemName: iosKeyboardFocused ? "keyboard.chevron.compact.down" : "keyboard")
                        .frame(minWidth: 36, minHeight: 32)
                }
                .buttonStyle(.bordered)
                .frame(minWidth: 44, minHeight: 44)
                .accessibilityLabel(iosKeyboardFocused ? "Hide keyboard" : "Show keyboard")
                #endif
            }
            .padding(.horizontal, RemiTheme.Spacing.m)
            .padding(.vertical, RemiTheme.Spacing.xs)
        }
        .background(.bar)
    }

    @ViewBuilder
    private func specialKeyButton(_ key: RemiTerminalKeyEncoder.SpecialKey) -> some View {
        Button {
            _ = sendInput(key.bytes)
        } label: {
            if let symbol = key.systemImage {
                Image(systemName: symbol)
                    .font(.footnote.weight(.medium))
                    .frame(minWidth: 24)
            } else if let text = key.shortLabel {
                Text(verbatim: text)
                    .font(.system(.footnote, design: .monospaced).weight(.medium))
            }
        }
        .buttonStyle(.bordered)
        #if os(iOS)
        .frame(minWidth: 44, minHeight: 44)
        #else
        .controlSize(.small)
        .frame(minHeight: 32)
        #endif
        .accessibilityLabel(key.accessibilityLabel)
    }

    private func requestInputFocus() {
        guard inputActive else { return }
        #if os(macOS)
        macInputFocused = true
        onFocusChanged(true)
        #elseif os(iOS)
        iosKeyboardFocused = true
        onFocusChanged(true)
        #endif
    }

    private func resignInputFocus() {
        #if os(macOS)
        macInputFocused = false
        onFocusChanged(false)
        #elseif os(iOS)
        iosKeyboardFocused = false
        onFocusChanged(false)
        #endif
    }

    #if os(macOS)
    private func handleMacKeyPress(_ press: KeyPress) -> KeyPress.Result {
        guard inputActive else { return .ignored }
        if press.modifiers.contains(.command) { return .ignored }
        let chunks = RemiTerminalKeyEncoder.encodeKeyPressChunks(
            key: press.key, characters: press.characters, modifiers: press.modifiers
        )
        guard !chunks.isEmpty else { return .ignored }
        for chunk in chunks {
            _ = sendInput(chunk)
        }
        return .handled
    }
    #endif

    static func age(since: Date, now: Date) -> String {
        "Reconnecting · \(max(0, Int(now.timeIntervalSince(since)))) s ago"
    }

    /// `short` is for a text size at which the whole line has no room.
    private func caption(_ text: String, short: String? = nil, systemImage: String = "eye") -> some View {
        ViewThatFits(in: .horizontal) {
            captionLine(text, systemImage: systemImage).lineLimit(1)
            captionLine(short ?? text, systemImage: systemImage)
        }
    }

    private func captionLine(_ text: String, systemImage: String) -> some View {
        Label { Text(verbatim: text).monospacedDigit() } icon: { Image(systemName: systemImage) }
            .font(.footnote)
            .foregroundStyle(.secondary)
            .padding(.horizontal, RemiTheme.Spacing.m)
            .padding(.vertical, RemiTheme.Spacing.xs)
    }
}

#if os(iOS)
/// Invisible UIKit `UIKeyInput` responder that captures software and hardware keyboard input
/// on iPhone and iPad when live terminal input is active.
@MainActor
struct RemiTerminalInputSink: UIViewRepresentable {
    let isActive: Bool
    @Binding var isFocused: Bool
    let onSendBytes: (Data) -> Void

    func makeUIView(context: Context) -> SinkView {
        let view = SinkView()
        view.isInputActive = isActive
        view.wantsFocus = isFocused
        view.onSendBytes = onSendBytes
        return view
    }

    func updateUIView(_ view: SinkView, context: Context) {
        view.isInputActive = isActive
        view.wantsFocus = isFocused
        view.onSendBytes = onSendBytes
        let focusBinding = $isFocused
        view.onFocusChanged = { focused in
            if focusBinding.wrappedValue != focused {
                Task { @MainActor in
                    if focusBinding.wrappedValue != focused {
                        focusBinding.wrappedValue = focused
                    }
                }
            }
        }
        view.syncFirstResponder()
    }

    static func dismantleUIView(_ view: SinkView, coordinator: ()) {
        view.onFocusChanged = nil
        view.isInputActive = false
        if view.isFirstResponder {
            _ = view.resignFirstResponder()
        }
    }

    @MainActor
    final class SinkView: UIView, UIKeyInput {
        var isInputActive = false
        var wantsFocus = false
        var onSendBytes: ((Data) -> Void)?
        var onFocusChanged: ((Bool) -> Void)?

        var autocorrectionType: UITextAutocorrectionType = .no
        var autocapitalizationType: UITextAutocapitalizationType = .none
        var smartQuotesType: UITextSmartQuotesType = .no
        var smartDashesType: UITextSmartDashesType = .no
        var smartInsertDeleteType: UITextSmartInsertDeleteType = .no
        var spellCheckingType: UITextSpellCheckingType = .no
        var keyboardType: UIKeyboardType = .asciiCapable

        override var canBecomeFirstResponder: Bool { isInputActive }
        /// Always true so the iOS soft-keyboard Backspace key invokes `deleteBackward()`.
        var hasText: Bool { true }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            syncFirstResponder()
        }

        func syncFirstResponder() {
            if isInputActive && wantsFocus {
                if window != nil && !isFirstResponder {
                    Task { @MainActor [weak self] in
                        guard let self, self.isInputActive, self.wantsFocus,
                              self.window != nil, !self.isFirstResponder else { return }
                        _ = self.becomeFirstResponder()
                    }
                }
            } else if isFirstResponder {
                Task { @MainActor [weak self] in
                    guard let self, self.isFirstResponder, !(self.isInputActive && self.wantsFocus) else { return }
                    _ = self.resignFirstResponder()
                }
            }
        }

        override func becomeFirstResponder() -> Bool {
            let became = super.becomeFirstResponder()
            if became { onFocusChanged?(true) }
            return became
        }

        override func resignFirstResponder() -> Bool {
            let resigned = super.resignFirstResponder()
            if resigned { onFocusChanged?(false) }
            return resigned
        }

        func insertText(_ text: String) {
            guard isInputActive else { return }
            for chunk in RemiTerminalKeyEncoder.encodeText(text) {
                onSendBytes?(chunk)
            }
        }

        func deleteBackward() {
            guard isInputActive else { return }
            onSendBytes?(RemiTerminalKeyEncoder.SpecialKey.backspace.bytes)
        }

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            guard isInputActive else {
                super.pressesBegan(presses, with: event)
                return
            }
            var unhandled = Set<UIPress>()
            for press in presses {
                if let key = press.key,
                   let bytes = RemiTerminalKeyEncoder.encodeHardwareKey(
                       keyCode: key.keyCode,
                       charactersIgnoringModifiers: key.charactersIgnoringModifiers,
                       modifierFlags: key.modifierFlags
                   ) {
                    onSendBytes?(bytes)
                } else {
                    unhandled.insert(press)
                }
            }
            if !unhandled.isEmpty {
                super.pressesBegan(unhandled, with: event)
            }
        }
    }
}
#endif

/// Why there is no picture: a title, one sentence and one step.
struct RemiTerminalReasonView: View {
    let reason: TerminalReason
    let machineName: String
    let act: (TerminalReason.Action) -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var copied = false

    var body: some View {
        GeometryReader { place in
            ScrollView {
                VStack(spacing: RemiTheme.Spacing.s) {
                    if !dynamicTypeSize.isAccessibilitySize {
                        Image(systemName: "terminal")
                            .font(.largeTitle.weight(.light))
                            .foregroundStyle(.secondary)
                            .accessibilityHidden(true)
                    }
                    Text(verbatim: reason.title(machine: name))
                        .font(.headline)
                    Text(verbatim: reason.sentence(machine: name))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                    if reason.action == .copySetting {
                        Text(verbatim: TerminalReason.setting)
                            .font(.system(.footnote, design: .monospaced))
                            // A longer line would be broken inside a word that has to be typed as it is.
                            .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(RemiTheme.Spacing.s)
                            .background(RemiTheme.Color.surface, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))
                            .textSelection(.enabled)
                            .multilineTextAlignment(.leading)
                    }
                    Button(copied ? "Copied" : reason.action.title) {
                        copied = reason.action == .copySetting
                        act(reason.action)
                    }
                    .buttonStyle(.plain)
                    .font(.headline)
                    .foregroundStyle(RemiTheme.Color.accentText)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    .contentShape(.rect)
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 340)
                .padding(RemiTheme.Spacing.l)
                .frame(maxWidth: .infinity, minHeight: place.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .onChange(of: reason) { _, _ in copied = false }
    }

    private var name: String { HubText.oneLine(machineName, limit: 60) }
}

#if DEBUG
#Preview("Terminal, live") {
    RemiTerminalPaneContent(pane: .picture(RemiPreviewData.wideTerminalSnapshot, staleSince: nil), machineName: "Studio", act: { _ in })
}

#Preview("Terminal, interactive unlocked") {
    RemiTerminalPaneContent(
        pane: .picture(RemiPreviewData.wideTerminalSnapshot, staleSince: nil),
        machineName: "Studio",
        act: { _ in },
        inputState: TerminalInputState(supportsInput: true, temporarilyUnlocked: true),
        canUseInput: true,
        inputActive: true
    )
}

#Preview("Terminal, off on the computer") {
    RemiTerminalPaneContent(pane: .reason(.viewingOff), machineName: "Studio", act: { _ in })
}
#endif
