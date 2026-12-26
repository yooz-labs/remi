import RemiKit
import RemiUI
import SwiftUI
import UIKit

/// A sheet the shell presents over any destination.
enum PhoneShellSheet: Identifiable {
    case newSession(machineID: String?, repository: String?)
    case pairing
    case preferences
    case machines
    case messageOutcomes
    /// The usage of a machine's profiles, or of one of them.
    case usage(machineID: String, profileID: String?)
    /// A relay notification question. One presentation with the others: two `.sheet`
    /// modifiers on one host cannot both be up.
    case relayNotification

    var id: String {
        switch self {
        case .newSession: "newSession"
        case .pairing: "pairing"
        case .preferences: "preferences"
        case .machines: "machines"
        case .messageOutcomes: "messageOutcomes"
        case .usage(let machineID, let profileID): "usage|\(machineID)|\(profileID ?? "")"
        case .relayNotification: "relayNotification"
        }
    }
}

private struct PhoneQuestionNotificationInput: Equatable {
    let currentQuestionIDsBySession: [String: Set<String>]
    let snapshotsBySession: [String: MachineQuestionConnectionSnapshot]
}

struct PhoneLiveRootView: View {
    let store: MachineStore
    @State private var questionNotificationPolicyState = RemiQuestionNotificationPolicy.State()
    @State private var questionFeedbackTrigger = 0
    @State private var answerFeedbackTrigger = 0
    @State private var notificationRouter = PhoneNotificationRouter.shared
    @State private var shell = PhoneShellState()
    /// Above the compact/regular switch, so a rebuilt session screen gets its
    /// pushed conversation and reading position back. A reference type: scroll position
    /// writes must not re-render this view.
    @State private var sessionViewStates = RemiSessionViewStateHolder()
    @State private var activeSheet: PhoneShellSheet?
    @State private var composerFocusRequest = 0
    @State private var pairingAttemptID: UUID?
    @State private var projectMenu: PhoneProjectMenu?
    @State private var relayNotifications = NativeRelayNotifications.shared
    @AppStorage(PhonePreferenceKey.haptics) private var hapticsEnabled = true
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmingSecureSetAside = false
    @SceneStorage("remi.phone.sidebarChoice") private var sidebarChoiceStorage = ""
    /// The shell root's width. Until its first geometry pass, an unchosen sidebar uses the narrow default.
    @State private var measuredWindowWidth: CGFloat?

    private var layoutMode: RemiLayoutMode {
        RemiLayoutMode.resolve(horizontalSizeClass: horizontalSizeClass)
    }

    private var chrome: RemiShellChrome { RemiShellChrome.resolve(mode: layoutMode) }

    private var sidebarPlacement: RemiSidebarPlacement {
        RemiSidebarPlacement(
            windowWidth: measuredWindowWidth,
            explicitChoice: RemiSidebarPlacement.ExplicitChoice(storageValue: sidebarChoiceStorage)
        )
    }

    private var columnVisibility: Binding<NavigationSplitViewVisibility> {
        Binding(
            get: { sidebarPlacement.visibility },
            set: { recordSidebarChoice(requestedVisibility: $0) }
        )
    }

    var body: some View {
        // Worked out once per pass and handed down: building them is the costly part of a
        // store tick, and the drawer, the Inbox and the session all need them.
        let sessions = allSessions
        let machines = machineSummaries
        return rootLayout(sessions: sessions, machines: machines)
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { width in
            measuredWindowWidth = width
        }
        // A row's long-press menu is drawn here, above the drawer and the detail pane, so it can
        // open beside its row whichever column the row is in.
        .environment(\.projectMenu, $projectMenu)
        .overlay { PhoneProjectMenuOverlay(menu: $projectMenu, besideRow: chrome.usesSidebar) }
        // The menu was built from the row as it was. When the drawer, the open session, the layout
        // or the machine's connection changes, or its session is gone, it is out of date: close it.
        .onChange(of: projectMenuValidity(sessions: sessions, machines: machines)) { _, valid in
            if !valid { projectMenu = nil }
        }
        .onChange(of: shell.isDrawerOpen) { _, _ in projectMenu = nil }
        .onChange(of: shell.destination) { _, _ in projectMenu = nil }
        .onChange(of: layoutMode) { _, _ in projectMenu = nil }
        .environment(\.remiComposerFocusRequest, composerFocusRequest)
        .background { keyboardCommands }
        .safeAreaInset(edge: .top, spacing: 0) {
            if store.outgoingCount > 0 {
                HStack {
                    Spacer()
                    Button("Message outcomes (\(store.outgoingCount))", systemImage: "tray") { present(.messageOutcomes) }
                }
                .padding(.horizontal)
                .padding(.vertical, RemiTheme.Spacing.xs)
                .background(.bar)
            }
            if let issue = store.secureProfileIssue {
                // A file read failure leaves secure entries unconnected; a save failure is retried (#1641).
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    Label(issue, systemImage: "lock.trianglebadge.exclamationmark")
                        .font(.footnote)
                    if store.secureProfileRecoveryAvailable {
                        Button("Remove saved secure connections", role: .destructive) { confirmingSecureSetAside = true }
                            .font(.footnote)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal)
                .padding(.vertical, RemiTheme.Spacing.xs)
                .background(.bar)
                .confirmationDialog("Remove saved secure connections?", isPresented: $confirmingSecureSetAside,
                                    titleVisibility: .visible) {
                    Button("Remove saved secure connections", role: .destructive) {
                        store.setAsideUnreadableSecureProfiles(from: .shared)
                    }
                } message: {
                    Text("The unreadable file is moved aside, unchanged, inside Remi's app data. Remi starts with no secure connections; add those machines again. Plain connections are not affected.")
                }
            }
        }
        .onChange(of: layoutMode, initial: true) { _, mode in
            shell.layoutModeChanged(to: mode)
        }
        .sheet(item: $activeSheet) { sheet in
            sheetContent(sheet)
        }
        .onChange(of: store.pairingAttempts) { _, _ in
            guard let id = pairingAttemptID, let result = store.pairingAttempt(id: id),
                  case .admitted = result.phase else { return }
            // A filter on another machine would hide the one just paired.
            shell.clearFilter()
            pairingAttemptID = nil
        }
        .onChange(of: store.machines.map { "\($0.id)|\($0.status)|\($0.activeSessions.map(\.sessionId))" }, initial: true) { _, _ in
            store.warmActiveTranscripts()
        }
        .onChange(of: store.transcriptRouteGenerations) { _, _ in
            store.warmActiveTranscripts()
        }
        .onChange(of: shell.destination, initial: true) { _, destination in
            prioritizeDestination(destination)
        }
        .onChange(of: store.machines.map(\.id), initial: true) { _, ids in
            shell.machinesChanged(ids: ids)
        }
        .onChange(of: store.persistableProfiles) { _, profiles in
            MachineConfigurationStore.shared.saveProfiles(profiles)
            relayNotifications.reconcileEndpoints()
        }
        // Secure (WSS) profiles live in their own file, read before any of them is dialed and
        // never written through the legacy store (#1641).
        .task {
            store.reconcileSecureProfiles(from: .shared)
            store.restoreProfileStatus(from: .shared)
            store.restoreDismissedUsageNotices(from: .standard)
        }
        // Retries a failed read (for example before first unlock) and any unsaved change.
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                store.reconcileSecureProfiles(from: .shared)
            } else if phase == .background {
                store.retireImageAttachmentsForLifecycle()
                PhoneBackgroundSuspensionCoordinator.flushPendingProfiles(in: store, notifications: relayNotifications)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in
            store.retireImageAttachmentsForLifecycle()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataDidBecomeAvailableNotification)) { _ in
            store.reconcileSecureProfiles(from: .shared)
        }
        .onChange(of: store.secureProfileRecords) { _, _ in
            store.persistSecureProfiles()
        }
        .onChange(of: relayNotifications.presentsRelayNotification, initial: true) { _, presents in
            if presents {
                activeSheet = .relayNotification
            } else if case .relayNotification = activeSheet {
                activeSheet = nil
            }
        }
        .onChange(of: relayNotifications.notificationSessionNavigation, initial: true) { _, destination in
            guard let destination else { return }
            guard store.notificationSessionDestination == destination else {
                relayNotifications.consumeNotificationSessionNavigation(destination); return
            }
            let questionID = store.notificationQuestionID(for: destination)
            activeSheet = nil
            shell.openFromNotification(route: PhoneSessionRoute(machineKey: destination.machineID,
                sessionID: destination.sessionID), questionID: questionID)
            relayNotifications.consumeNotificationSessionNavigation(destination)
            relayNotifications.closeNotification()
        }
        .onChange(of: relayNotifications.notificationUsageNavigation, initial: true) { _, machineID in
            guard let machineID else { return }
            activeSheet = .usage(machineID: machineID, profileID: nil)
            relayNotifications.consumeNotificationUsageNavigation()
        }
        .remiKeepsUsageSignalsCurrent(in: store)
        .onChange(of: activeSheet?.id) { old, new in
            // However the panel went away (swipe, Close, another sheet), tell the store.
            if old == PhoneShellSheet.relayNotification.id, new != old {
                relayNotifications.closeNotification()
            }
        }
        .task { routePendingNotification() }
        .sensoryFeedback(.warning, trigger: questionFeedbackTrigger) { _, _ in
            hapticsEnabled
        }
        .sensoryFeedback(.impact(weight: .medium), trigger: answerFeedbackTrigger) { _, _ in
            hapticsEnabled
        }
        .onChange(of: questionNotificationInput, initial: true) { _, input in
            let update = RemiQuestionNotificationPolicy.update(
                state: questionNotificationPolicyState,
                currentQuestionIDsBySession: input.currentQuestionIDsBySession,
                snapshotsBySession: input.snapshotsBySession
            )
            PhoneNotificationCoordinator.remove(ids: Array(update.identitiesToRemove))
            for id in update.identitiesToPost {
                guard let question = allQuestions.first(where: { $0.id == id }),
                      let destination = destination(forQuestionIdentity: id),
                      let questionID = destination.questionID,
                      let message = rawQuestion(machineID: destination.machineID,
                          sessionID: destination.sessionID, questionID: questionID)
                else { continue }
                Task {
                    await PhoneNotificationCoordinator.notify(
                        id: id,
                        // The full session name: a notification shows no machine beside it,
                        // so the machine prefix is what says where the session runs (#1647).
                        title: "\(question.sessionName) needs you",
                        body: question.text,
                        destination: destination,
                        message: message,
                        store: store
                    )
                }
            }
            if !update.identitiesToPost.isEmpty {
                questionFeedbackTrigger += 1
            }
            questionNotificationPolicyState = update.state
        }
        .onChange(of: notificationRouter.destination) { _, destination in
            guard destination != nil else { return }
            routePendingNotification()
        }
        .onChange(of: store.resumedSessionDestination) { _, destination in
            guard let destination else { return }
            // Lands only while this resume is still pending: any navigation the person made
            // since clears it (PhoneShellState), and then the landing must not move them.
            shell.landResume(
                ResumeSessionKey(machineID: destination.machineID, sessionID: destination.requestedSessionID),
                at: PhoneSessionRoute(machineKey: destination.machineID, sessionID: destination.sessionID)
            )
            store.consumeResumedSessionDestination(id: destination.id)
        }
    }

    /// Whether the open row menu still describes the list: its session is still there and, if it
    /// offers actions that need the machine, the machine is still connected. A menu built before
    /// either changed would offer actions (Resume, New session here) that no longer work.
    private func projectMenuValidity(sessions: [RemiSessionSummary], machines: [RemiMachineSummary]) -> Bool {
        guard let menu = projectMenu else { return true }
        let stillListed = sessions.contains { "\($0.machineID)|\($0.id)" == menu.id }
        let machineID = menu.id.split(separator: "|", maxSplits: 1).first.map(String.init)
        let connected = machines.first { $0.id == machineID }?.reachability == .connected
        // A menu for a machine that was never connected has no connected-only actions to go stale.
        return stillListed && (connected || !menu.requiresConnection)
    }

    /// Compact: the drawer over the content. Regular: the same drawer content as a
    /// persistent sidebar beside the same destination content.
    @ViewBuilder
    private func rootLayout(sessions: [RemiSessionSummary], machines: [RemiMachineSummary]) -> some View {
        if chrome.usesSidebar {
            NavigationSplitView(columnVisibility: columnVisibility) {
                drawerContent(sessions: sessions, machines: machines)
                    .phoneSidebarEnvironment(chrome)
                    .toolbar(.hidden, for: .navigationBar)
                    .background(RemiTheme.Color.sidebarTint)
                    .navigationSplitViewColumnWidth(RemiTheme.Size.sidebarWidth)
            } detail: {
                // No `toolbar(removing: .sidebarToggle)`: the system's toggle is what shows once the
                // sidebar is hidden (see `shellContent`), so removing it would leave a hidden
                // sidebar with no control on a device without a keyboard.
                shellContent(sessions: sessions, machines: machines)
            }
            .navigationSplitViewStyle(.balanced)
        } else {
            PhoneShell(state: $shell, chrome: chrome) {
                shellContent(sessions: sessions, machines: machines)
            } drawer: {
                drawerContent(sessions: sessions, machines: machines)
            }
        }
    }

    /// Hardware-keyboard commands, in step with the Mac app: Command-N new session,
    /// Option-Command-Up and Down previous and next session, Control-Command-S the sidebar,
    /// Command-L the message field.
    ///
    /// These are invisible buttons, not scene-level `.commands`. Commands reach this view's
    /// state only through focused values, and whether an iPhone-family app builds a main
    /// menu from them on iOS 27 is not something this change could check. The cost of
    /// buttons: the system's shortcut overlay does not list them, and each one must carry
    /// its own guard (`keyboardGuard`) so it never acts behind a sheet or the open drawer.
    private var keyboardCommands: some View {
        Group {
            Button("New session") { present(.newSession(machineID: shell.filteredMachineKey, repository: nil)) }
                .keyboardShortcut("n", modifiers: .command)
                .disabled(!keyboardGuard.allows(.newSession))
            Button("Previous session") { stepSession(by: -1) }
                .keyboardShortcut(.upArrow, modifiers: [.command, .option])
                .disabled(!keyboardGuard.allows(.previousSession))
            Button("Next session") { stepSession(by: 1) }
                .keyboardShortcut(.downArrow, modifiers: [.command, .option])
                .disabled(!keyboardGuard.allows(.nextSession))
            Button("Toggle sidebar") { toggleSidebar() }
                .keyboardShortcut("s", modifiers: [.command, .control])
                .disabled(!keyboardGuard.allows(.toggleSidebar))
            Button("Focus message field") { composerFocusRequest += 1 }
                .keyboardShortcut("l", modifiers: .command)
                .disabled(!keyboardGuard.allows(.focusComposer))
        }
        .opacity(0)
        .frame(width: 0, height: 0)
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }

    private var keyboardGuard: RemiKeyboardCommandGuard {
        RemiKeyboardCommandGuard(
            sheetIsActive: activeSheet != nil,
            drawerIsOpen: shell.isDrawerOpen,
            hasSelectedSession: shell.selectedRoute != nil,
            hasConnectedMachine: !availableSessionMachines.isEmpty
        )
    }

    private func stepSession(by offset: Int) {
        guard let next = RemiSessionNavigation.shifted(
            from: shell.selectedSessionKey,
            in: allSessions,
            machineKey: shell.filteredMachineKey,
            offset: offset
        ) else { return }
        selectSession(next)
    }

    private func toggleSidebar() {
        if chrome.usesSidebar {
            let currentVisibility = sidebarPlacement.visibility
            let requestedVisibility: NavigationSplitViewVisibility = currentVisibility == .detailOnly ? .all : .detailOnly
            recordSidebarChoice(requestedVisibility: requestedVisibility)
        } else {
            shell.toggleDrawer()
        }
    }

    private func recordSidebarChoice(requestedVisibility: NavigationSplitViewVisibility) {
        guard let choice = RemiSidebarPlacement.choiceToRecord(
            requestedVisibility: requestedVisibility,
            currentVisibility: sidebarPlacement.visibility
        ) else { return }
        sidebarChoiceStorage = choice.storageValue
    }

    private func shellContent(sessions: [RemiSessionSummary], machines: [RemiMachineSummary]) -> some View {
        // Built here, before the NavigationStack. Doing it this way made the Inbox refresh
        // live when a machine changes state; building it inside the stack's closure did
        // not. The mechanism is not verified (#1592).
        let destination = destinationContent(sessions: sessions, machines: machines)
        return NavigationStack {
            destination
                .toolbar {
                    if chrome.showsMenuButton {
                        ToolbarItem(placement: .topBarLeading) { menuButton }
                    } else if chrome.showsSidebarToggle(sidebarHidden: sidebarPlacement.visibility == .detailOnly) {
                        // Only while the sidebar shows. Once it is hidden the split view adds
                        // its own toggle to this bar, and drawing ours as well gave two
                        // sidebar icons side by side (iPad and iPhone Duo).
                        ToolbarItem(placement: .topBarLeading) { sidebarToggleButton }
                    }
                }
        }
    }

    /// The sidebar toggle for while the sidebar shows, drawn here because the sidebar's own bar
    /// is hidden and the system adds no toggle then. It follows the same recorded sidebar choice
    /// and visibility as the keyboard shortcut through `sidebarPlacement` and `recordSidebarChoice`.
    /// When the sidebar is hidden the system's toggle appears in this bar by itself (checked on
    /// iPad and on iPhone Duo), so this one steps aside.
    private var sidebarToggleButton: some View {
        Button {
            toggleSidebar()
        } label: {
            Label("Toggle sidebar", systemImage: "sidebar.leading")
                .labelStyle(.iconOnly)
                .frame(
                    minWidth: RemiTheme.Size.minimumTapTarget,
                    minHeight: RemiTheme.Size.minimumTapTarget
                )
                .contentShape(.rect)
        }
    }

    // iOS 27 has `topBarPinnedTrailing` only; there is no pinned leading placement.
    private var menuButton: some View {
        Button {
            shell.toggleDrawer()
        } label: {
            Label("Menu", systemImage: "line.3.horizontal")
                .labelStyle(.iconOnly)
                .frame(
                    minWidth: RemiTheme.Size.minimumTapTarget,
                    minHeight: RemiTheme.Size.minimumTapTarget
                )
                .contentShape(.rect)
        }
    }

    @ViewBuilder
    private func destinationContent(sessions: [RemiSessionSummary], machines: [RemiMachineSummary]) -> some View {
        switch shell.destination {
        case .board:
            boardContent(sessions: sessions, machines: machines)
        case .inbox:
            inboxContent(sessions: sessions, machines: machines)
        case .session(let route):
            sessionContent(route, sessions: sessions)
                .safeAreaInset(edge: .top, spacing: 0) { sessionNoticeBanner }
        }
    }

    /// The Board and the Inbox draw `noticeMessage` in their own headers; a session screen has none,
    /// so the shell draws it above one. A failed notification answer opens its session and sets a
    /// notice, which would otherwise stay hidden there.
    @ViewBuilder
    private var sessionNoticeBanner: some View {
        if let noticeMessage {
            RemiFeedbackBanner(message: noticeMessage, tone: .information, onDismiss: dismissNotice)
                .padding(.horizontal)
                .padding(.vertical, RemiTheme.Spacing.xs)
                .background(.bar)
        }
    }

    private func boardContent(sessions: [RemiSessionSummary], machines: [RemiMachineSummary]) -> some View {
        PhoneBoardScreen(
            sessions: sessions,
            machines: machines,
            loadedMachines: Set(store.machines.filter { $0.status == .connected && $0.hasLoadedSessions }.map(\.id)),
            questions: allQuestions,
            errorMessage: store.latestOperationError ?? store.latestError?.message,
            noticeMessage: noticeMessage,
            transcript: boardEntries,
            onAnswer: { answer(machineID: $0, sessionId: $1, questionId: $2, value: $3) },
            onSubmit: { submit(machineID: $0, sessionId: $1, questionId: $2, values: $3) },
            onCancel: { cancel(machineID: $0, sessionId: $1, questionId: $2) },
            onOpen: selectSession,
            onSend: { await send($1, to: $0) },
            canCreateSession: !availableSessionMachines.isEmpty,
            onNewSession: { activeSheet = .newSession(machineID: nil, repository: nil) },
            onPresentPairing: { activeSheet = .pairing },
            onPresentPreferences: { activeSheet = .preferences },
            onManageMachines: { activeSheet = .machines },
            onDismissError: store.clearLatestError,
            onDismissNotice: dismissNotice,
            onPrepareComposer: { store.prepareComposer(machineID: $0.machineID, sessionID: $0.id) },
            onReconnectComposer: { store.reconnectComposer(machineID: $0.machineID, sessionID: $0.id) },
            clearComputerDraft: { RemiComposerClearActions(store: store, machineID: $0.machineID, sessionID: $0.id) },
            draft: draft(of:),
            onPutBackOutgoing: { store.putBackOutgoing(presentationID: $0) },
            onRemoveImage: { session in
                Task { await store.removeImageFromDraft(machineID: session.machineID, sessionID: session.id) }
            },
            usageAction: usageAction,
            onSubagentControl: requestSubagentControl
        )
        .remiAsksForUsage(of: store)
    }

    private func usageAction(_ session: RemiSessionSummary) -> (() -> Void)? {
        RemiSessionProfileUsage(store: store, session: session)?.action { machineID, profileID in
            present(.usage(machineID: machineID, profileID: profileID))
        }
    }

    /// Take over or hand back a delegated worker (M2). The store settles it from the result; a
    /// lost or uncertain outcome reads the state again and never retries.
    private func requestSubagentControl(_ session: RemiSessionSummary, _ action: SubagentControlAction) {
        Task { await store.requestSubagentControl(machineID: session.machineID, sessionID: session.id, action: action) }
    }

    private func inboxContent(sessions: [RemiSessionSummary], machines: [RemiMachineSummary]) -> some View {
        InboxScreen(
            questions: allQuestions,
            sessions: sessions,
            machines: machines,
            sessionMachines: store.machines,
            errorMessage: store.latestOperationError ?? store.latestError?.message,
            noticeMessage: noticeMessage,
            usageNotices: store.profileUsageNotices,
            onAnswer: { answer(machineID: $0, sessionId: $1, questionId: $2, value: $3) },
            onSubmit: { submit(machineID: $0, sessionId: $1, questionId: $2, values: $3) },
            onCancel: { cancel(machineID: $0, sessionId: $1, questionId: $2) },
            onOpenUsage: { activeSheet = .usage(machineID: $0.machineID, profileID: $0.profileID) },
            onDismissUsage: store.dismissUsageNotice,
            onNewSession: { activeSheet = .newSession(machineID: nil, repository: nil) },
            onOpenQuestionSession: openQuestionSession,
            onPresentPairing: { activeSheet = .pairing },
            onPresentPreferences: { activeSheet = .preferences },
            onManageMachines: { activeSheet = .machines },
            onDismissError: store.clearLatestError,
            onDismissNotice: dismissNotice
        )
        .remiAsksForUsage(of: store)
    }

    private func drawerContent(sessions: [RemiSessionSummary], machines: [RemiMachineSummary]) -> some View {
        PhoneDrawerView(
            sessions: sessions,
            machines: machines,
            filter: shell.drawerFilter,
            questionCount: RemiInboxPresentation.waitingCount(in: store),
            destination: shell.destination,
            canCreateSession: !availableSessionMachines.isEmpty,
            onClose: { shell.closeDrawer() },
            onSelectAllMachines: { shell.clearFilter() },
            onSelectMachine: { shell.selectMachineFilter($0) },
            onManageMachines: { present(.machines) },
            onResumeSession: resumeSession,
            onNewSessionHere: { present(.newSession(machineID: $0, repository: $1)) },
            usageAction: usageAction,
            onSelectBoard: { shell.select(.board) },
            onSelectInbox: { shell.select(.inbox) },
            onSelectSession: selectSession,
            onNewSession: { present(.newSession(machineID: shell.filteredMachineKey, repository: nil)) },
            onAddMachine: { present(.pairing) },
            onPreferences: { present(.preferences) }
        )
        // A hidden sidebar can stay in the hierarchy; the compact drawer leaves it.
        .remiAsksForUsage(of: store, isShown: !chrome.usesSidebar || sidebarPlacement.visibility != .detailOnly)
    }

    private func present(_ sheet: PhoneShellSheet) {
        shell.closeDrawer()
        activeSheet = sheet
    }

    /// `machineKey` is the machine profile id (`MachineState.id`), the id the rest of this
    /// view uses. Switching it to the authenticated machine identity id is a follow-up;
    /// `store.machine(withIdentifier:)` already accepts either.
    private func route(for session: RemiSessionSummary) -> PhoneSessionRoute {
        PhoneSessionRoute(machineKey: session.machineID, sessionID: session.id)
    }

    private func prioritizeDestination(_ destination: PhoneShellDestination) {
        switch destination {
        case .session(let route):
            let restoredViewID = sessionViewStates.state(
                for: RemiSessionKey(machineID: route.machineKey, sessionID: route.sessionID)
            ).selectedViewID
            let conversationID = route.conversationID ?? (restoredViewID.isEmpty ? nil : restoredViewID)
            store.prioritizeTranscript(
                machineID: route.machineKey,
                sessionID: route.sessionID,
                conversationID: conversationID
            )
        case .board, .inbox:
            store.clearPrioritizedTranscript()
        }
    }

    private func selectSession(_ session: RemiSessionSummary) {
        let restoredViewID = sessionViewStates.state(for: session.key).selectedViewID
        let conversationID = restoredViewID.isEmpty ? nil : restoredViewID
        store.prioritizeTranscript(
            machineID: session.machineID,
            sessionID: session.id,
            conversationID: conversationID
        )
        store.ensureTranscript(machineID: session.machineID, sessionId: session.id)
        if let conversationID {
            store.ensureTranscript(machineID: session.machineID, sessionId: conversationID)
        }
        shell.selectSession(machineKey: session.machineID, sessionID: session.id)
    }

    /// Navigates to the conversation of `target` and focuses its question. It never answers.
    private func openQuestionSession(_ target: RemiInboxPresentation.OpenTarget, questionID: String) {
        store.prioritizeTranscript(
            machineID: target.machineID,
            sessionID: target.sessionID,
            conversationID: target.conversationID
        )
        store.ensureTranscript(machineID: target.machineID, sessionId: target.sessionID)
        if let conversationID = target.conversationID, conversationID != target.sessionID {
            store.ensureTranscript(machineID: target.machineID, sessionId: conversationID)
        }
        // Opening a subagent conversation of the session already on screen changes the
        // route's conversation id on purpose (the screen must show that conversation); the
        // same route is a no-op.
        shell.openFromNotification(
            route: PhoneSessionRoute(
                machineKey: target.machineID,
                sessionID: target.sessionID,
                conversationID: target.conversationID
            ),
            questionID: questionID
        )
    }

    @ViewBuilder
    private func sheetContent(_ sheet: PhoneShellSheet) -> some View {
        switch sheet {
        case .newSession(let machineID, let repository):
            PhoneNewSessionSheet(
                machines: availableSessionMachines,
                recentRepositories: store.recentRepositoriesByMachine,
                machineLabels: RemiMachineStripPresentation.uniqueLabels(for: machineSummaries),
                preferredMachineID: machineID,
                preferredRepository: repository,
                store: store,
                onCreate: createSession
            )
        case .pairing:
            pairingScreen { activeSheet = nil }
                .presentationSizing(.form)
        case .messageOutcomes:
            RemiOutgoingHistoryView(groups: store.outgoingHistory) { key, id in
                store.dismissOutgoing(groupID: key, messageID: id)
            }
        case .usage(let machineID, let profileID):
            RemiMachineUsageView(store: store, machineID: machineID, profileID: profileID)
        case .preferences:
            PhonePreferencesSheet(publicIdentity: store.publicIdentity, store: store,
                relayNotifications: relayNotifications)
        case .relayNotification:
            RelayNotificationPanel(store: store, onClose: relayNotifications.closeNotification) { destination in
                guard store.notificationSessionDestination == destination else { return }
                let questionID = store.notificationQuestionID(for: destination)
                relayNotifications.closeNotification()
                activeSheet = nil
                shell.openFromNotification(route: PhoneSessionRoute(machineKey: destination.machineID,
                    sessionID: destination.sessionID), questionID: questionID)
            }
                .presentationSizing(.form)
        case .machines:
            PhoneMachinesSheet(
                machines: machineSummaries,
                states: store.machines,
                publicIdentity: store.publicIdentity,
                enablingRelayNotifications: relayNotifications.enabling,
                onRemove: removeMachine,
                onRetryApproval: store.retryApproval,
                onRetryConnection: store.retryConnection,
                onSetConnectionPreference: { store.setConnectionPreference($1, for: $0) },
                onEnableRelayNotifications: relayNotifications.enable,
                onDone: { activeSheet = nil },
                pairingContent: { close in pairingScreen(onDone: close) },
                notificationStates: store.pairedNotificationStates,
                onRevokeNotifications: relayNotifications.revoke,
                profiles: PhoneMachineProfilesEntry(
                    count: { state in store.lastKnownProfileStatus(machineID: state.id)?.profiles.count },
                    note: { state in
                        if case .incapable(let message) = store.accountProfileSupport(machineID: state.id) { return message }
                        return nil
                    },
                    content: { state in
                        AnyView(
                            RemiProfileManagerView(
                                store: store,
                                machineID: state.id,
                                sessions: allSessions.filter { $0.machineID == state.id },
                                onOpenSession: { session in
                                    activeSheet = nil
                                    selectSession(session)
                                },
                                style: .adaptive
                            )
                        )
                    }
                )
            )
            .presentationSizing(.page)
        }
    }

    /// The pairing screen, shared by the root sheet and the one the Machines sheet hosts.
    private func pairingScreen(onDone: @escaping () -> Void) -> some View {
        NavigationStack {
            PairingScreen(
                publicIdentity: store.publicIdentity,
                machineStates: store.machines,
                pairingAttempts: store.pairingAttempts,
                onCancelPairing: store.cancelPairing,
                secureAddressConflict: secureAddressConflict,
                onAddMachine: addMachine
            )
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done", action: onDone)
                }
            }
        }
    }

    private var availableSessionMachines: [MachineState] {
        store.machines.filter { $0.status == .connected }
    }

    /// The notice the Board, the Inbox and a session screen show, one at a time, in the order `dismissNotice` clears them.
    private var noticeMessage: String? {
        notificationRouter.notice ?? store.latestOperationNotice ?? relayNotifications.notice
            ?? store.relayNotificationNotice
    }

    private func dismissNotice() {
        if notificationRouter.notice != nil {
            notificationRouter.notice = nil
        } else if store.latestOperationNotice != nil {
            store.clearLatestError()
        } else if relayNotifications.notice != nil {
            relayNotifications.clearNotice()
        } else {
            store.clearRelayNotificationNotice()
        }
    }

    private var machineSummaries: [RemiMachineSummary] {
        store.machines.map { machine in
            RemiMachineSummary(
                id: machine.id,
                machineIdentityID: machine.machineDescriptor?.id,
                name: machine.displayName,
                address: machine.endpoint.displayAddress,
                reachability: reachability(machine.status),
                transport: .of(machine),
                sessionCount: machine.activeSessions.count,
                openQuestionCount: machine.questions.count,
                hasCurrentSessionList: machine.hasCurrentSessionList
            )
        }
    }

    private var allSessions: [RemiSessionSummary] {
        store.machines.flatMap { machine in
            machine.sessions.filter { $0.source == "daemon" || $0.canResume == true }.map { session in
                let count = machine.questions.count { $0.sessionId == session.sessionId }
                let harness = store.nativeChatHarness(machineID: machine.id, session: session)
                let box = store.composerPresentation(machineID: machine.id, session: session)
                return RemiSessionSummary(
                    id: session.sessionId,
                    machineID: machine.id,
                    machineIdentityID: session.machineId ?? machine.machineDescriptor?.id,
                    machineName: machine.displayName,
                    name: session.name ?? URL(fileURLWithPath: session.projectPath).lastPathComponent,
                    harness: harness ?? LegacyComposer.unnamedHarness,
                    project: URL(fileURLWithPath: session.projectPath).lastPathComponent,
                    projectPath: session.projectPath,
                    lastActivity: session.lastActivity,
                    status: session.source == "daemon"
                        ? (count > 0 ? .needsYou : RemiSessionStatus(activityStatus: machine.activityStatus(for: session))
                            .whileMachine(connected: machine.status == .connected))
                        : .offline,
                    lastMessage: session.lastMessage,
                    openQuestionCount: count,
                    isLive: session.source == "daemon",
                    canTerminate: session.source == "daemon",
                    canResume: machine.endpoint.relayPin == nil && session.source != "daemon" && session.canResume == true,
                    isResuming: store.resumingSessions.contains(ResumeSessionKey(
                        machineID: machine.id,
                        sessionID: session.sessionId
                    )),
                    resumeIdentity: session.source == "daemon" ? nil : String(session.sessionId.prefix(8)),
                    resumeError: machine.endpoint.relayPin != nil && session.source != "daemon"
                        ? "Resume this session on the machine. Relay Resume is unavailable."
                        : store.resumeErrorsBySession[ResumeSessionKey(
                        machineID: machine.id,
                        sessionID: session.sessionId
                    )],
                    profileBadge: RemiSessionProfileBadge(evidence: store.sessionProfileEvidence(
                        machineID: machine.id, sessionID: session.sessionId)),
                    controls: store.sessionControls(machineID: machine.id, sessionID: session.sessionId),
                    usage: store.sessionUsageSignal(machineID: machine.id, session: session),
                    acceptsTypedChat: store.nativeChatAvailable(machineID: machine.id, session: session),
                    composer: box,
                    chatMode: session.chatMode,
                    structuredChat: box == nil ? store.structuredChatComposerState(machineID: machine.id, session: session) : nil,
                    composerTransportID: store.composerTransportID(machineID: machine.id, sessionID: session.sessionId),
                    imageHoldsText: store.imageAttachment(machineID: machine.id, sessionID: session.sessionId).holdsText,
                    subagent: RemiSubagentPresentation(store: store, machine: machine, session: session),
                    subagentAttention: RemiSubagentAttentionPresentation(store: store, machine: machine, session: session)
                )
            }
        }
    }

    private var allQuestions: [RemiQuestionCardModel] {
        let active = store.machines.flatMap { machine in
            machine.questions.map { presentation($0, machine: machine) }
        }
        let resolved: [RemiQuestionCardModel] = store.recentlyResolvedQuestions.compactMap { record in
            guard let machine = store.machine(withIdentifier: record.machineID) else {
                return nil
            }
            return presentation(
                record.message,
                machine: machine,
                state: .resolvedElsewhere(resolutionSource(record.resolvedBy))
            )
        }
        return active + resolved
    }

    private var questionNotificationInput: PhoneQuestionNotificationInput {
        var currentQuestionIDsBySession: [String: Set<String>] = [:]
        var snapshotsBySession: [String: MachineQuestionConnectionSnapshot] = [:]

        for machine in store.machines {
            let sessionIDs = Set(machine.activeSessions.map(\.sessionId))
                .union(machine.questions.map(\.sessionId))
            for sessionID in sessionIDs {
                let session = questionNotificationSession(machineID: machine.id, sessionID: sessionID)
                currentQuestionIDsBySession[session] = []
                if let snapshot = machine.currentQuestionSnapshot(for: sessionID) {
                    snapshotsBySession[session] = snapshot
                }
            }

            for message in machine.questions {
                let session = questionNotificationSession(machineID: machine.id, sessionID: message.sessionId)
                currentQuestionIDsBySession[session, default: []].insert(message.question.id)
            }
        }

        return PhoneQuestionNotificationInput(
            currentQuestionIDsBySession: currentQuestionIDsBySession,
            snapshotsBySession: snapshotsBySession
        )
    }

    private func questionNotificationSession(machineID: String, sessionID: String) -> String {
        "\(machineID)|\(sessionID)"
    }

    private func questions(machineID: String, sessionID sessionId: String) -> [RemiQuestionCardModel] {
        guard let owner = store.machine(withIdentifier: machineID) else { return [] }
        let active = owner.questions.filter { $0.sessionId == sessionId }.map {
            presentation($0, machine: owner)
        }
        let resolved: [RemiQuestionCardModel] = store.recentlyResolvedQuestions.compactMap { record in
            guard record.message.sessionId == sessionId, record.machineID == owner.id,
                  let machine = store.machine(withIdentifier: record.machineID)
            else { return nil }
            return presentation(
                record.message,
                machine: machine,
                state: .resolvedElsewhere(resolutionSource(record.resolvedBy))
            )
        }
        return active + resolved
    }

    private func presentation(
        _ message: QuestionMessage,
        machine: MachineState,
        state: RemiQuestionState = .pending
    ) -> RemiQuestionCardModel {
        let question = message.question
        let kind = RemiQuestionKind(wireValue: question.kind)
        return RemiQuestionCardModel(
            id: RemiQuestionCardModel.identity(
                machineID: machine.id,
                sessionID: message.sessionId,
                questionID: question.id
            ),
            questionID: question.id,
            kind: kind,
            text: question.text,
            detail: question.detail,
            machineID: machine.id,
            machineIdentityID: machine.machineDescriptor?.id,
            machineName: machine.displayName,
            sessionID: message.sessionId,
            sessionName: machine.sessions.first(where: { $0.sessionId == message.sessionId })?.name
                ?? message.sessionId,
            agentID: question.agentId,
            options: question.options.map { option in
                RemiQuestionOption(
                    id: option.value,
                    label: option.label,
                    detail: option.description,
                    role: kind.optionRole(isYes: option.isYes, isNo: option.isNo),
                    grantsForSession: option.standingGrant != nil || option.sessionGrant != nil,
                    isRecommended: option.isRecommended
                )
            },
            steps: (question.questions ?? []).enumerated().map { index, step in
                RemiQuestionStep(
                    id: String(index),
                    header: step.header,
                    text: step.text,
                    allowsMultipleSelection: step.multiSelect,
                    allowsFreeText: !step.multiSelect,
                    options: step.options.enumerated().map { optionIndex, option in
                        RemiQuestionOption(
                            id: String(optionIndex),
                            label: option.label,
                            detail: option.description,
                            isRecommended: option.isRecommended
                        )
                    }
                )
            },
            terminalOnly: question.terminalOnly == true
                || question.answerPath == QuestionAnswerPath.none
                || question.hasUnknownAnswerPath,
            answerPath: answerPath(question.answerPath),
            state: state
        )
    }

    private func answerPath(_ value: QuestionAnswerPath?) -> RemiAnswerPath? {
        switch value {
        case .some(.structured): .structured
        case .some(.keystroke): .keystroke
        case .some(.none): RemiAnswerPath.none
        case nil: nil
        }
    }

    private func resolutionSource(_ value: QuestionResolvedBy?) -> RemiResolutionSource? {
        switch value {
        case .phone: .phone
        case .lockscreen: .lockscreen
        case .terminal: .terminal
        case .harness: .harness
        case .timeout: .timeout
        case nil: nil
        }
    }

    private func transcriptInput(machineID: String, sessionID: String) -> PhoneTranscriptInput {
        let key = store.sessionKey(machineID: machineID, sessionID: sessionID)
        return PhoneTranscriptInput(conversationID: sessionID, source: store.transcriptsBySession[key],
            pending: pendingEntries(machineID: machineID, sessionID: sessionID))
    }

    private func pendingEntries(machineID: String, sessionID: String) -> [RemiTranscriptEntry] {
        store.outgoingMessages(machineID: machineID, sessionID: sessionID).map {
            RemiTranscriptEntry(outgoing: $0, putBack: store.putBackState(of: $0))
        }
    }

    private func confirmedTranscript(machineID: String, sessionID: String) -> [RemiTranscriptEntry] {
        let key = store.sessionKey(machineID: machineID, sessionID: sessionID)
        // The shared display model (M2 sender attribution included), the same one the Mac uses.
        return (store.transcriptsBySession[key]?.entries ?? []).compactMap(RemiTranscriptEntry.init(transcript:))
    }

    /// The latest 24 confirmed entries, followed by any pending messages.
    private func boardEntries(_ session: RemiSessionSummary) -> [RemiTranscriptEntry] {
        let key = store.sessionKey(machineID: session.machineID, sessionID: session.id)
        return (store.transcriptsBySession[key]?.compactMappedSuffix(24, RemiTranscriptEntry.init(transcript:)) ?? [])
            + pendingEntries(machineID: session.machineID, sessionID: session.id)
    }

    private func answer(machineID: String, sessionId: String, questionId: String, value: String) {
        answerFeedbackTrigger += 1
        store.answer(
            machineID: machineID,
            sessionId: sessionId,
            questionId: questionId,
            answer: value,
            claudeSessionId: rawQuestion(machineID: machineID, sessionID: sessionId, questionID: questionId)?.claudeSessionId
        )
    }

    private func submit(
        machineID: String,
        sessionId: String,
        questionId: String,
        values: [RemiQuestionStepSelection]
    ) {
        answerFeedbackTrigger += 1
        store.answer(
            machineID: machineID,
            sessionId: sessionId,
            questionId: questionId,
            answer: "",
            claudeSessionId: rawQuestion(machineID: machineID, sessionID: sessionId, questionID: questionId)?.claudeSessionId,
            selections: values.compactMap { value in
                guard let questionIndex = Int(value.stepID) else { return nil }
                return AnswerSelection(
                    questionIndex: questionIndex,
                    optionIndices: value.optionIDs.compactMap(Int.init).sorted(),
                    text: value.text
                )
            }
        )
    }

    private func cancel(machineID: String, sessionId: String, questionId: String) {
        answerFeedbackTrigger += 1
        store.answer(
            machineID: machineID,
            sessionId: sessionId,
            questionId: questionId,
            answer: "",
            claudeSessionId: rawQuestion(machineID: machineID, sessionID: sessionId, questionID: questionId)?.claudeSessionId,
            cancel: true
        )
    }

    private func send(_ intent: SessionSendIntent, to session: RemiSessionSummary) async -> Bool {
        let binding = store.machine(withIdentifier: session.machineID)?.sessions
            .first { $0.sessionId == session.id }?.claudeSessionId
        return await store.send(intent, claudeSessionId: binding)
    }

    private func addMachine(_ request: AddMachineRequest) -> UUID? {
        switch request {
        case .pairing(let payload, let label):
            let id = store.beginPairing(payload, label: label)
            pairingAttemptID = id
            return id
        case .endpoint(let endpoint):
            // Same reason as a paired machine: do not let a filter hide the new one.
            shell.clearFilter()
            relayNotifications.machineWillChange(endpoint)
            if endpoint.secure { store.reconcileSecureProfiles(from: .shared) }
            store.addMachine(endpoint)
            MachineConfigurationStore.shared.saveProfiles(store.persistableProfiles)
            store.persistSecureProfiles()
            return nil
        }
    }

    /// Read after the secure file is reconciled, so an entry another process saved counts too.
    private func secureAddressConflict(_ endpoint: MachineEndpoint) -> String? {
        store.reconcileSecureProfiles(from: .shared)
        return store.secureAddressConflict(endpoint)
    }

    private func removeMachine(_ machineID: String) {
        guard let machine = store.machine(withIdentifier: machineID) else { return }
        relayNotifications.machineWillChange(machine.endpoint)
        if store.removeMachine(machine.endpoint) { relayNotifications.didForget(machine.endpoint) }
        MachineConfigurationStore.shared.saveProfiles(store.persistableProfiles)
        store.persistSecureProfiles()
    }

    private func createSession(
        endpoint: MachineEndpoint,
        directory: String,
        harness: String,
        args: [String],
        workspace: WorkspaceRequest?
    ) {
        store.createSession(
            on: endpoint,
            directory: directory,
            harness: harness,
            args: args,
            workspace: workspace
        )
    }

    private func resumeSession(machineID: String, sessionID: String) {
        guard let machine = store.machine(withIdentifier: machineID) else { return }
        shell.beginResume(ResumeSessionKey(machineID: machine.id, sessionID: sessionID))
        store.resumeSession(on: machine.endpoint, sessionId: sessionID)
    }

    private func rawQuestion(machineID: String, sessionID: String, questionID: String) -> QuestionMessage? {
        store.machine(withIdentifier: machineID)?.question(sessionID: sessionID, questionID: questionID)
    }

    private func destination(forQuestionIdentity id: String) -> RemiNavigationDestination? {
        for machine in store.machines {
            if let message = machine.questions.first(where: {
                RemiQuestionCardModel.identity(
                    machineID: machine.id,
                    sessionID: $0.sessionId,
                    questionID: $0.question.id
                ) == id
            }) {
                return RemiNavigationDestination(
                    machineID: machine.id,
                    sessionID: message.sessionId,
                    questionID: message.question.id,
                    agentID: message.question.agentId
                )
            }
        }
        return nil
    }

    private func routePendingNotification() {
        guard let destination = notificationRouter.destination else { return }
        // A sheet would hide the session this notification opens.
        activeSheet = nil
        shell.openFromNotification(
            route: PhoneSessionRoute(
                machineKey: destination.machineID,
                sessionID: destination.sessionID,
                conversationID: destination.agentID
            ),
            questionID: destination.questionID
        )
        notificationRouter.destination = nil
    }

    @ViewBuilder
    private func sessionContent(_ route: PhoneSessionRoute, sessions: [RemiSessionSummary]) -> some View {
        if let machine = store.machine(withIdentifier: route.machineKey),
           let session = sessions.first(where: { $0.machineID == machine.id && $0.id == route.sessionID }) {
            sessionScreen(session, route: route)
        } else if store.machine(withIdentifier: route.machineKey) == nil {
            // The machine was removed: nothing can bring this session back, so leave at
            // once. A known machine whose session is briefly missing keeps the grace period.
            Color.clear.onAppear { shell.sessionVanished(route) }
        } else {
            reconnectingPlaceholder(route)
        }
    }

    /// One draft for the session's card and its screen (`MachineStore.drafts`).
    private func draft(of session: RemiSessionSummary) -> SessionDraft {
        store.drafts[store.sessionKey(machineID: session.machineID, sessionID: session.id)]
    }

    private func sessionScreen(_ session: RemiSessionSummary, route: PhoneSessionRoute) -> some View {
        let focus = shell.focusQuestionID(for: route)
        let viewsKey = store.sessionKey(machineID: session.machineID, sessionID: session.id)
        return SessionScreen(
            session: session,
            chatMediaStore: store,
            transcriptInput: transcriptInput(machineID: session.machineID, sessionID: session.id),
            questions: questions(machineID: session.machineID, sessionID: session.id),
            views: store.sessionViewsBySession[viewsKey] ?? [],
            viewsLoaded: store.sessionViewsBySession[viewsKey] != nil,
            isLoadingTranscript: { store.isLoadingTranscript(machineID: session.machineID, sessionID: $0) },
            initialConversationID: route.conversationID,
            initialQuestionID: focus,
            transcriptInputForView: { transcriptInput(machineID: session.machineID, sessionID: $0) },
            onSelectView: { viewID in
                store.prioritizeTranscript(
                    machineID: session.machineID,
                    sessionID: session.id,
                    conversationID: viewID == session.id ? nil : viewID
                )
                store.ensureTranscript(machineID: session.machineID, sessionId: viewID)
            },
            onAnswer: { answer(machineID: session.machineID, sessionId: session.id, questionId: $0, value: $1) },
            onSubmit: { submit(machineID: session.machineID, sessionId: session.id, questionId: $0, values: $1) },
            onCancel: { cancel(machineID: session.machineID, sessionId: session.id, questionId: $0) },
            onSend: { await send($0, to: session) },
            onDismissOutgoing: { id in
                store.dismissOutgoing(presentationID: id)
            },
            onTerminate: { store.terminateSession(machineID: session.machineID, sessionId: session.id) },
            onClose: { shell.select(.board) },
            focusQuestionRequest: focus,
            draft: draft(of: session),
            onPutBackOutgoing: { store.putBackOutgoing(presentationID: $0) },
            restoredState: sessionViewStates.state(for: session.key),
            onViewStateChange: { state in sessionViewStates.update(session.key) { $0 = state } },
            panes: panes(for: session),
            imageAttachment: session.structuredChat == nil || session.imageHoldsText ? imageAttachment(for: session) : nil,
            onComposerReconnect: { store.reconnectComposer(machineID: session.machineID, sessionID: session.id) },
            clearComputerDraft: RemiComposerClearActions(store: store, machineID: session.machineID, sessionID: session.id),
            onSubagentControl: { requestSubagentControl(session, $0) },
            profileUsage: RemiSessionProfileUsage(store: store, session: session),
            modelActions: RemiComposerModelActions(store: store, machineID: session.machineID, sessionID: session.id) {
                present(.newSession(machineID: session.machineID, repository: session.projectPath))
            }
        )
        .remiAsksForUsage(of: store)
        .id(route)
        .onAppear { store.acknowledgeSubagentAttention(machineID: session.machineID, sessionID: session.id) }
        .task(id: session.composerTransportID) {
            store.prepareComposer(machineID: session.machineID, sessionID: session.id)
        }
        .task(id: store.transcriptRouteGeneration(machineID: session.machineID, sessionID: route.conversationID ?? session.id)) {
            store.ensureTranscript(machineID: session.machineID, sessionId: route.conversationID ?? session.id)
        }
        .task(id: activeSubagentGeneration(for: session, route: route)) {
            if let conversationID = activeConversationID(for: session, route: route),
               conversationID != (route.conversationID ?? session.id) {
                store.ensureTranscript(machineID: session.machineID, sessionId: conversationID)
            }
        }
        .onChange(of: shell.pendingFocus, initial: true) { _, _ in
            guard shell.focusQuestionID(for: route) != nil else { return }
            // Consume in a later transaction so SessionScreen's own onChange sees the
            // request first.
            Task { @MainActor in _ = shell.consumeFocus(for: route) }
        }
    }

    private func activeConversationID(for session: RemiSessionSummary, route: PhoneSessionRoute) -> String? {
        if let conversationID = route.conversationID, !conversationID.isEmpty {
            return conversationID
        }
        let restored = sessionViewStates.state(for: session.key).selectedViewID
        return restored.isEmpty ? nil : restored
    }

    private func activeSubagentGeneration(for session: RemiSessionSummary, route: PhoneSessionRoute) -> UUID? {
        guard let conversationID = activeConversationID(for: session, route: route),
              conversationID != (route.conversationID ?? session.id)
        else { return nil }
        return store.transcriptRouteGeneration(machineID: session.machineID, sessionID: conversationID)
    }

    /// Image attachment state and callbacks for a live session (#1313).
    private func imageAttachment(for session: RemiSessionSummary) -> SessionImageAttachment {
        let machineID = session.machineID
        let sessionID = session.id
        return SessionImageAttachment(
            state: store.imageAttachment(machineID: machineID, sessionID: sessionID),
            unavailableReason: store.imageAttachmentBlock(machineID: machineID, sessionID: sessionID),
            canSendImageOnly: store.canSendImageOnlyDraft(machineID: machineID, sessionID: sessionID),
            onBeginSelection: {
                store.beginImageSelection(machineID: machineID, sessionID: sessionID)
            },
            onRegisterProviderTask: { token, task in
                store.registerImageProviderTask(task, for: token)
            },
            onReleaseSelection: { token in
                store.releaseImageAdmission(token)
            },
            onStageWithToken: { token, data, type in
                await store.stageImage(admissionToken: token, data: data, sourceContentType: type)
            },
            onCancel: {
                await store.cancelImageAttachment(machineID: machineID, sessionID: sessionID)
            },
            onAddToDraft: {
                await store.addStagedImageToDraft(machineID: machineID, sessionID: sessionID)
            },
            onClearStatus: { confirmed in
                await store.dismissImageAttachment(
                    machineID: machineID,
                    sessionID: sessionID,
                    confirmedPossibleReference: confirmed
                )
            }
        )
    }

    /// The terminal of this session, and its file download (#1639, #1641).
    private func panes(for session: RemiSessionSummary) -> SessionPanes {
        let machineID = session.machineID
        let sessionID = session.id
        return SessionPanes(
            terminal: RemiSessionTerminal(store: store, machineID: machineID, sessionID: sessionID,
                                          onPairRelay: { present(.pairing) }),
            filesBlock: store.fileDownloadBlock(machineID: machineID, sessionID: sessionID),
            download: store.fileDownload(machineID: machineID, sessionID: sessionID),
            tick: { store.tickPanes() },
            beginDownload: { store.beginFileDownload(machineID: machineID, sessionID: sessionID, path: $0) },
            cancelDownload: { store.cancelFileDownload(machineID: machineID, sessionID: sessionID) },
            discardDownload: { store.discardFileDownload(machineID: machineID, sessionID: sessionID) })
    }

    private func reconnectingPlaceholder(_ route: PhoneSessionRoute) -> some View {
        VStack(spacing: RemiTheme.Spacing.s) {
            ProgressView()
            Text("Reconnecting")
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .combine)
        .task(id: route) {
            try? await Task.sleep(for: .seconds(8))
            guard !Task.isCancelled else { return }
            shell.sessionVanished(route)
        }
    }

    private func reachability(_ status: MachineConnectionStatus) -> RemiMachineReachability {
        switch status {
        case .connected: .connected
        case .connecting: .connecting
        case .waitingForApproval, .waitingForRelayConfirmation: .waitingForApproval
        case .disconnected, .unavailable: .unreachable
        }
    }
}
