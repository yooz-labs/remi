import AppKit
import RemiKit
import RemiUI
import SwiftUI

struct MacLiveRootView: View {
    let store: MachineStore
    var localDiscovery = MacThisMacDiscovery()

    @AppStorage("remi.mac.selected-machine") private var selectedMachineID = ""
    @AppStorage("remi.mac.selected-session") private var selectedSessionID = ""
    @AppStorage("remi.mac.last-threads") private var lastThreadsStorage = ""
    @SceneStorage("remi.mac.column-layout") private var columnLayoutStorage = ""
    @SceneStorage("remi.mac.drafts") private var draftsStorage = ""
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openSettings) private var openSettings
    @State private var draftBox = MacDraftBox()
    @State private var draftFlush: Task<Void, Never>?
    @State private var showingInbox = false
    /// The command center is the landing view; leaving it for a conversation is remembered.
    @AppStorage("remi.mac.shows-board") private var showingBoard = true
    /// When each currently connected machine connected. A hub lists its sessions before its
    /// per-session daemons do, so until a machine has been connected for the grace period a
    /// remembered thread missing from its list is waited for, not replaced.
    @State private var connectedAt: [String: Date] = [:]
    /// Bumped when a machine's grace period ends, to run `reconcileNavigation` then.
    @State private var graceTick = 0
    /// The session `reconcileNavigation` chose as a fallback; `onChange` skips recording it.
    @State private var autoSelected: (machineID: String, sessionID: String)?
    @State private var showingNewSession = false
    @State private var showingMessageOutcomes = false
    @State private var showingJump = false
    @State private var newSessionMachineID: String?
    @State private var newSessionRepository: String?
    @State private var showingAddMachine = false
    @State private var pairingAttemptID: UUID?
    @State private var pendingMachineRemoval: MachineState?
    @State private var confirmingSecureSetAside = false
    @State private var notificationRouter = MacNotificationRouter.shared
    @State private var notificationPermission = MacNotificationPermission.shared
    @State private var dismissedNotificationPermission = false
    @AppStorage(NativeNotificationPreferences.questionsKey) private var questionNotifications = true
    @AppStorage(NativeNotificationPreferences.turnCompleteKey) private var turnCompleteNotifications = false
    /// The usage that a warning or an Inbox notice opened.
    @State private var openedUsage: OpenedUsage?
    @State private var notificationDestination: RemiNavigationDestination?
    @State private var pendingResume: ResumeSessionKey?
    @State private var relayNotifications = NativeRelayNotifications.shared
    @State private var columnVisibility = NavigationSplitViewVisibility.all
    @State private var expandedColumnVisibility = NavigationSplitViewVisibility.all
    @State private var preferredCompactColumn = NavigationSplitViewColumn.sidebar

    private var sidebarColumn: some View {
        List(selection: sidebarSelection) {
            MacMachineProblemRows(
                machines: machineSummaries,
                onSelect: { sidebarSelection.wrappedValue = .machine($0) }
            )
            boardRow
            inboxRow
            MacThisMacStatus(store: store, discovery: localDiscovery)
                .task(id: scenePhase) {
                    if scenePhase == .active { await localDiscovery.scanWhileVisible() }
                }
            ForEach(store.machines) { machine in
                MacMachineSidebarRow(
                    machine: machinePresentation(machine),
                    label: machineLabels[machine.id] ?? machine.displayName,
                    recovery: RemiMachineRecoveryState.resolve(
                        status: machine.status,
                        isRelay: machine.endpoint.relayPin != nil
                    )
                )
                    .tag(RemiMacSidebarSelection.machine(machine.id))
                    .contextMenu {
                        Button("Profiles and Usage…", systemImage: "person.crop.rectangle.stack") {
                            openProfiles(for: machine.id)
                        }
                        Divider()
                        PairedNotificationControls(state: store.pairedNotificationState(for: machine.endpoint),
                            busy: relayNotifications.enabling, connected: machine.status == .connected,
                            enable: { relayNotifications.enable(on: machine.endpoint) },
                            revoke: { relayNotifications.revoke(on: machine.endpoint) })
                        Button("Remove machine", systemImage: "trash", role: .destructive) {
                            pendingMachineRemoval = machine
                        }
                    }
            }
        }
        .navigationSplitViewColumnWidth(min: 210, ideal: 240, max: 300)
        .navigationTitle("Remi")
        .toolbar {
            if #available(macOS 26.1, *) {
                ToolbarItem {
                    Button {
                        showingAddMachine = true
                    } label: {
                        Label("Add machine", systemImage: "desktopcomputer.and.arrow.down")
                    }
                    .help("Add another Remi machine (Shift-Command-N)")
                }
                .visibilityPriority(.high)
            } else {
                ToolbarItem {
                    Button {
                        showingAddMachine = true
                    } label: {
                        Label("Add machine", systemImage: "desktopcomputer.and.arrow.down")
                    }
                    .help("Add another Remi machine (Shift-Command-N)")
                }
            }
        }
    }

    private var mainContent: some View {
        Group {
            if store.machines.isEmpty {
                MacFirstRunView(store: store, localDiscovery: localDiscovery, onAddMachine: { showingAddMachine = true })
            } else if showingBoard {
                NavigationSplitView {
                    sidebarColumn
                } detail: {
                    boardDetail
                }
            } else {
                NavigationSplitView(
                    columnVisibility: $columnVisibility,
                    preferredCompactColumn: $preferredCompactColumn
                ) {
                    sidebarColumn
                } content: {
                    Group {
                        if showingInbox {
                            MacInboxColumn(
                                questions: allQuestions,
                                sessions: allSessions,
                                machines: machineSummaries,
                                usageNotices: store.profileUsageNotices,
                                canCreateSession: !sessionCreationMachines.isEmpty,
                                onAnswer: answerFromInbox,
                                onSubmit: submitFromInbox,
                                onCancel: cancelFromInbox,
                                onOpen: openFromInbox,
                                onOpenUsage: { openedUsage = .init(machineID: $0.machineID, profileID: $0.profileID) },
                                onDismissUsage: store.dismissUsageNotice,
                                onNewSession: { presentNewSession() }
                            )
                            .remiAsksForUsage(of: store, isShown: columnVisibility != .detailOnly)
                        } else if let responder = localDiscovery.responder,
                                  case .saved(let id, .waitingForApproval, _) = store.localHubMatch(responder),
                                  id == selectedMachineID {
                            ScrollView {
                                MacThisMacCard(store: store, discovery: localDiscovery).padding()
                            }
                        } else {
                            MacSessionsColumn(
                                machine: selectedMachine,
                                sessions: visibleSessions,
                                selection: sessionSelection,
                                publicIdentity: store.publicIdentity,
                                onResume: resume,
                                onRetryApproval: store.retryApproval,
                                onRetryConnection: store.retryConnection,
                                onNewSession: { presentNewSession() },
                                onNewSessionHere: { presentNewSession(repository: $0) },
                                onTerminate: { store.terminateSession(machineID: $0.machineID, sessionId: $0.id) },
                                usageAction: usageAction
                            )
                            .remiAsksForUsage(of: store, isShown: columnVisibility != .detailOnly)
                        }
                    }
                    .navigationSplitViewColumnWidth(min: 380, ideal: 480, max: 620)
                    .navigationTitle(showingInbox ? "Inbox" : "Sessions")
                    .toolbar {
                        if #available(macOS 26.1, *) {
                            ToolbarItem {
                                Button {
                                    presentNewSession()
                                } label: {
                                    Label("New session", systemImage: "plus")
                                }
                                .help("Start a new session (Command-N)")
                                .disabled(sessionCreationMachines.isEmpty)
                            }
                            .visibilityPriority(.high)
                        } else {
                            ToolbarItem {
                                Button {
                                    presentNewSession()
                                } label: {
                                    Label("New session", systemImage: "plus")
                                }
                                .help("Start a new session (Command-N)")
                                .disabled(sessionCreationMachines.isEmpty)
                            }
                        }
                    }
                } detail: {
                    if showingInbox {
                        MacInboxDetailState(
                            needsYouSessionCount: allSessions.count { $0.status == .needsYou },
                            onOpenNext: { jumpToNeedsYou(offset: 1) }
                        )
                    } else if let session = visibleSessions.first(where: { $0.id == selectedSessionID }) {
                        let viewsKey = store.sessionKey(machineID: session.machineID, sessionID: session.id)
                        MacSessionDetail(
                            session: session,
                            chatMediaStore: store,
                            transcript: transcript(machineID: session.machineID, sessionID: session.id),
                            questions: questions(for: session.id),
                            views: store.sessionViewsBySession[viewsKey] ?? [],
                            viewsLoaded: store.sessionViewsBySession[viewsKey] != nil,
                            initialConversationID: notificationDestination?.agentID,
                            initialQuestionID: notificationDestination?.questionID,
                            transcriptForView: { transcript(machineID: session.machineID, sessionID: $0) },
                            isLoadingTranscript: { store.isLoadingTranscript(machineID: session.machineID, sessionID: $0) },
                            onSelectView: { store.ensureTranscript(machineID: session.machineID, sessionId: $0) },
                            onAnswer: { questionId, value in
                                store.answer(
                                    machineID: session.machineID,
                                    sessionId: session.id,
                                    questionId: questionId,
                                    answer: value,
                                    claudeSessionId: rawQuestion(
                                        machineID: session.machineID,
                                        sessionID: session.id,
                                        questionID: questionId
                                    )?.claudeSessionId
                                )
                            },
                            onSubmit: { questionId, selections in
                                store.answer(
                                    machineID: session.machineID,
                                    sessionId: session.id,
                                    questionId: questionId,
                                    answer: "",
                                    claudeSessionId: rawQuestion(
                                        machineID: session.machineID,
                                        sessionID: session.id,
                                        questionID: questionId
                                    )?.claudeSessionId,
                                    selections: selections.compactMap { selection in
                                        guard let questionIndex = Int(selection.stepID) else { return nil }
                                        return AnswerSelection(
                                            questionIndex: questionIndex,
                                            optionIndices: selection.optionIDs.compactMap(Int.init).sorted(),
                                            text: selection.text
                                        )
                                    }
                                )
                            },
                            onCancel: { questionId in
                                store.answer(
                                    machineID: session.machineID,
                                    sessionId: session.id,
                                    questionId: questionId,
                                    answer: "",
                                    claudeSessionId: rawQuestion(
                                        machineID: session.machineID,
                                        sessionID: session.id,
                                        questionID: questionId
                                    )?.claudeSessionId,
                                    cancel: true
                                )
                            },
                            onSend: { await send($0, to: session) },
                            onDismissOutgoing: { id in
                                store.dismissOutgoing(presentationID: id)
                            },
                            onResume: session.canResume ? { resume(session) } : nil,
                            onTerminate: { store.terminateSession(machineID: session.machineID, sessionId: session.id) },
                            draft: draft(of: session),
                            onPutBackOutgoing: { store.putBackOutgoing(presentationID: $0) },
                            route: sessionRoute(for: session),
                            terminal: sessionTerminal(for: session),
                            imageAttachment: session.structuredChat == nil || session.imageHoldsText ? sessionImageAttachment(for: session) : nil,
                            onComposerReconnect: { store.reconnectComposer(machineID: session.machineID, sessionID: session.id) },
                            clearComputerDraft: RemiComposerClearActions(store: store, machineID: session.machineID, sessionID: session.id),
                            onSubagentControl: { requestSubagentControl(session, $0) },
                            profileUsage: RemiSessionProfileUsage(store: store, session: session)
                        )
                        .remiAsksForUsage(of: store)
                        .task(id: session.key) {
                            store.acknowledgeSubagentAttention(machineID: session.machineID, sessionID: session.id)
                        }
                        .id(notificationDestination ?? RemiNavigationDestination(
                            machineID: session.machineID,
                            sessionID: session.id
                        ))
                        .task(id: session.composerTransportID) {
                            store.prepareComposer(machineID: session.machineID, sessionID: session.id)
                        }
                        .task(id: store.transcriptRouteGeneration(machineID: session.machineID, sessionID: session.id)) {
                            store.ensureTranscript(machineID: session.machineID, sessionId: session.id)
                        }
                    } else if notificationDestination != nil {
                        ContentUnavailableView(
                            "Conversation unavailable",
                            systemImage: "bubble.left.and.bubble.right",
                            description: Text("The session may have ended or the machine may be offline.")
                        )
                    } else {
                        MacSelectSessionState(
                            canCreateSession: !sessionCreationMachines.isEmpty,
                            onNewSession: { presentNewSession() }
                        )
                    }
                }
                .navigationSplitViewStyle(.prominentDetail)
            }
        }
    }

    var body: some View {
        // Split columns can paint beneath a root safe-area inset on Mac (#1141).
        VStack(spacing: 0) {
            feedbackBanner
            secureProfileIssueBanner
            notificationPermissionBanner
            if store.outgoingCount > 0 {
                HStack {
                    Spacer()
                    Button("Message outcomes (\(store.outgoingCount))", systemImage: "tray") { showingMessageOutcomes = true }
                }
                .padding(.horizontal)
                .padding(.vertical, RemiTheme.Spacing.xs)
            }
            mainContent
        }
        .focusedSceneValue(\.macWorkspace, workspaceActions)
        .background { RemiDraftObserver(store.drafts, onChange: scheduleDraftFlush) }
        .task {
            // Secure (WSS) profiles live in their own file, read before any of them is dialed
            // and never written through the legacy store (#1641).
            store.reconcileSecureProfiles(from: .shared)
            store.restoreProfileStatus(from: .shared)
            store.restoreDismissedUsageNotices(from: .standard)
            restoreColumnLayout()
            reconcileNavigation()
            await notificationPermission.refresh()
        }
        .task(id: GraceWindow(connectedAt: connectedAt, tick: graceTick)) {
            let now = Date()
            let ends = connectedAt.values
                .map { $0.addingTimeInterval(RemiLastThreads.defaultGrace) }
                .filter { $0 > now }
            guard let earliest = ends.min() else { return }
            guard (try? await Task.sleep(for: .seconds(earliest.timeIntervalSince(now)))) != nil
            else { return }
            graceTick += 1
            reconcileNavigation()
        }
        .onChange(of: connectedMachineIDs, initial: true) { _, ids in
            let now = Date()
            var next: [String: Date] = [:]
            for id in ids { next[id] = connectedAt[id] ?? now }
            connectedAt = next
            reconcileNavigation()
        }
        .onChange(of: selectedSessionID) { _, sessionID in
            // The flag never outlives the next selection change, whatever the outcome.
            let auto = autoSelected
            autoSelected = nil
            guard RemiLastThreads.shouldRecord(
                machineID: selectedMachineID, sessionID: sessionID, autoSelected: auto
            ) else { return }
            var threads = RemiLastThreads(storage: lastThreadsStorage)
            threads.remember(machineID: selectedMachineID, sessionID: sessionID)
            lastThreadsStorage = threads.storageValue
        }
        .onChange(of: store.machines.map(\.id), initial: true) { _, machineIDs in
            // The store can fill asynchronously: an empty list must never wipe the memory.
            guard !machineIDs.isEmpty else { return }
            var threads = RemiLastThreads(storage: lastThreadsStorage)
            threads.prune(keepingMachines: Set(machineIDs))
            lastThreadsStorage = threads.storageValue
        }
        .onChange(of: currentColumnLayout) { _, layout in
            columnLayoutStorage = layout.storageValue
        }
        .onChange(of: store.persistableProfiles) { _, profiles in
            MachineConfigurationStore.shared.saveProfiles(profiles)
            relayNotifications.reconcileEndpoints()
        }
        .onChange(of: store.secureProfileRecords) { _, _ in
            _ = store.persistSecureProfiles()
        }
        .onChange(of: store.machines.map(\.status)) { _, _ in store.warmActiveTranscripts() }
        .onChange(of: store.transcriptRouteGenerations) { _, _ in store.warmActiveTranscripts() }
        .onChange(of: navigationSnapshot, initial: true) { _, _ in
            store.warmActiveTranscripts()
            reconcileNavigation()
            validateColumnLayout()
            restoreDrafts()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                store.reconcileSecureProfiles(from: .shared)
                Task { await notificationPermission.refresh() }
            } else if phase == .background {
                store.retireImageAttachmentsForLifecycle()
                _ = store.persistSecureProfiles()
                flushDrafts()
            } else {
                flushDrafts()
            }
        }
        // Command-Q may end the process without scenePhase leaving active.
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willTerminateNotification)) { _ in
            store.retireImageAttachmentsForLifecycle()
            _ = store.persistSecureProfiles()
            flushDrafts()
        }
        .onChange(of: notificationRouter.destination, initial: true) { _, destination in
            guard let destination else { return }
            navigateToNotification(destination)
            notificationRouter.destination = nil
        }
        .onChange(of: store.resumedSessionDestination) { _, destination in
            guard let destination,
                  pendingResume == ResumeSessionKey(
                    machineID: destination.machineID,
                    sessionID: destination.requestedSessionID
                  ),
                  selectedMachineID == destination.machineID,
                  selectedSessionID == destination.requestedSessionID
            else { return }
            pendingResume = nil
            selectedMachineID = destination.machineID
            selectedSessionID = destination.sessionID
            preferredCompactColumn = .detail
            store.consumeResumedSessionDestination(id: destination.id)
        }
        .onChange(of: store.pairingAttempts) { _, _ in
            guard let id = pairingAttemptID, let result = store.pairingAttempt(id: id),
                  case .admitted(let profileID) = result.phase else { return }
            showingInbox = false
            showingBoard = false
            selectedMachineID = profileID
            selectedSessionID = ""
            pendingResume = nil
            pairingAttemptID = nil
        }
        .sheet(isPresented: $showingJump) {
            MacJumpPalette(
                sessions: allSessions,
                questions: allQuestions,
                onChoose: { result in
                    showingJump = false
                    switch result {
                    case .session(let session): openFromBoard(session)
                    case .question(let card, _):
                        // The same path as the Inbox, so the card is focused, and the owner
                        // session need not be in the list.
                        openFromInbox(
                            RemiInboxPresentation.OpenTarget(
                                machineID: card.machineID, sessionID: card.sessionID, conversationID: card.agentID
                            ),
                            questionID: card.questionID
                        )
                    }
                },
                onClose: { showingJump = false }
            )
        }
        .onChange(of: localDiscovery.openMachineID, initial: true) { _, id in
            guard let id else { return }
            sidebarSelection.wrappedValue = .machine(id)
            localDiscovery.openMachineID = nil
        }
        .onChange(of: MacProfilesNavigation.shared.requestedSession, initial: true) { _, session in
            guard let session else { return }
            MacProfilesNavigation.shared.requestedSession = nil
            openFromBoard(session)
        }
        .sheet(isPresented: $showingAddMachine) {
            MacAddMachineSheet(
                pairingAttempts: store.pairingAttempts,
                publicIdentity: store.publicIdentity,
                onCancelPairing: store.cancelPairing,
                secureAddressConflict: secureAddressConflict
            ) { request in
                switch request {
                case .pairing(let payload, let label):
                    let id = store.beginPairing(payload, label: label)
                    pairingAttemptID = id
                    return id
                case .endpoint(let endpoint):
                    relayNotifications.machineWillChange(endpoint)
                    if endpoint.secure { store.reconcileSecureProfiles(from: .shared) }
                    store.addMachine(endpoint)
                    MachineConfigurationStore.shared.saveProfiles(store.persistableProfiles)
                    _ = store.persistSecureProfiles()
                    return nil
                }
            }
        }
        .onChange(of: relayNotifications.notificationSessionNavigation, initial: true) { _, destination in
            guard let destination else { return }
            guard store.notificationSessionDestination == destination else {
                relayNotifications.consumeNotificationSessionNavigation(destination); return
            }
            navigateToNotification(.init(machineID: destination.machineID, sessionID: destination.sessionID))
            relayNotifications.consumeNotificationSessionNavigation(destination)
            relayNotifications.closeNotification()
        }
        .onChange(of: relayNotifications.notificationUsageNavigation, initial: true) { _, machineID in
            guard let machineID else { return }
            openedUsage = .init(machineID: machineID, profileID: nil)
            relayNotifications.consumeNotificationUsageNavigation()
        }
        .remiKeepsUsageSignalsCurrent(in: store)
        .sheet(item: $openedUsage) { usage in
            RemiMachineUsageView(store: store, machineID: usage.machineID, profileID: usage.profileID)
                .frame(minWidth: 480, minHeight: 400)
        }
        .sheet(isPresented: $relayNotifications.presentsRelayNotification, onDismiss: relayNotifications.closeNotification) {
            RelayNotificationPanel(store: store, onClose: relayNotifications.closeNotification) { destination in
                guard store.notificationSessionDestination == destination else { return }
                navigateToNotification(.init(machineID: destination.machineID, sessionID: destination.sessionID))
                relayNotifications.closeNotification()
            }
                .frame(minWidth: 440, minHeight: 320)
        }
        .sheet(isPresented: $showingMessageOutcomes) {
            RemiOutgoingHistoryView(groups: store.outgoingHistory) { key, id in
                store.dismissOutgoing(groupID: key, messageID: id)
            }
            .frame(minWidth: 480, minHeight: 400)
        }
        .sheet(isPresented: $showingNewSession, onDismiss: {
            newSessionMachineID = nil
            newSessionRepository = nil
        }) {
            MacLiveNewSessionSheet(
                machines: sessionCreationMachines,
                recentRepositories: store.recentRepositoriesByMachine,
                preferredMachineID: newSessionMachineID,
                preferredRepository: newSessionRepository,
                store: store
            ) { endpoint, directory, harness, args, workspace in
                store.createSession(
                    on: endpoint,
                    directory: directory,
                    harness: harness,
                    args: args,
                    workspace: workspace
                )
            }
        }
        .confirmationDialog(
            "Remove \(pendingMachineRemoval?.displayName ?? "machine")?",
            isPresented: Binding(
                get: { pendingMachineRemoval != nil },
                set: { if !$0 { pendingMachineRemoval = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("Remove machine", role: .destructive) {
                guard let machine = pendingMachineRemoval else { return }
                relayNotifications.machineWillChange(machine.endpoint)
                if store.removeMachine(machine.endpoint) { relayNotifications.didForget(machine.endpoint) }
                relayNotifications.reconcileEndpoints()
                MachineConfigurationStore.shared.saveProfiles(store.persistableProfiles)
                _ = store.persistSecureProfiles()
                pendingMachineRemoval = nil
                reconcileNavigation()
            }
            Button("Cancel", role: .cancel) { pendingMachineRemoval = nil }
        } message: {
            Text("Remi will forget this endpoint and its cached conversations on this Mac. Sessions on the machine keep running.")
        }
    }

    @ViewBuilder private var secureProfileIssueBanner: some View {
        if let issue = store.secureProfileIssue {
            HStack(spacing: RemiTheme.Spacing.s) {
                Label(issue, systemImage: "lock.trianglebadge.exclamationmark")
                    .font(.footnote)
                Spacer(minLength: RemiTheme.Spacing.s)
                if store.secureProfileRecoveryAvailable {
                    Button("Remove saved secure connections", role: .destructive) {
                        confirmingSecureSetAside = true
                    }
                    .font(.footnote)
                }
            }
            .padding(.horizontal, RemiTheme.Spacing.m)
            .padding(.vertical, RemiTheme.Spacing.xs)
            .background(.bar)
            .confirmationDialog(
                "Remove saved secure connections?",
                isPresented: $confirmingSecureSetAside,
                titleVisibility: .visible
            ) {
                Button("Remove saved secure connections", role: .destructive) {
                    _ = store.setAsideUnreadableSecureProfiles(from: .shared)
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("The unreadable file is moved aside, unchanged, inside Remi's app data. Remi starts with no secure connections; add those machines again. Plain connections are not affected.")
            }
        }
    }

    /// Read after the secure file is reconciled, so an entry saved elsewhere counts too (#1641).
    private func secureAddressConflict(_ endpoint: MachineEndpoint) -> String? {
        store.reconcileSecureProfiles(from: .shared)
        return store.secureAddressConflict(endpoint)
    }

    private var displayedSessionGuard: RemiMacDisplayedSessionGuard {
        RemiMacDisplayedSessionGuard(
            showingBoard: showingBoard,
            showingInbox: showingInbox,
            selectedMachineID: selectedMachine?.id,
            selectedSessionID: selectedSessionID
        )
    }

    private func isDisplayedSession(machineID: String, sessionID: String) -> Bool {
        displayedSessionGuard.isDisplayed(machineID: machineID, sessionID: sessionID)
    }

    private func sessionRoute(for session: RemiSessionSummary) -> RemiSessionPaneRoute {
        RemiSessionPaneRoute(
            machineID: session.machineID, sessionID: session.id,
            routeGeneration: store.transcriptRouteGeneration(machineID: session.machineID, sessionID: session.id))
    }

    private func sessionTerminal(for session: RemiSessionSummary) -> RemiSessionTerminal {
        RemiSessionTerminal(store: store, machineID: session.machineID, sessionID: session.id,
                            onPairRelay: { showingAddMachine = true })
    }

    /// Machine- and session-qualified image attachment bridge (#1313, #1641).
    private func sessionImageAttachment(for session: RemiSessionSummary) -> MacSessionImageAttachment {
        let machineID = session.machineID
        let sessionID = session.id
        let route = sessionRoute(for: session)
        return MacSessionImageAttachment(
            route: route,
            state: store.imageAttachment(machineID: machineID, sessionID: sessionID),
            unavailableReason: store.imageAttachmentBlock(machineID: machineID, sessionID: sessionID),
            canSendImageOnly: store.canSendImageOnlyDraft(machineID: machineID, sessionID: sessionID),
            isDisplayed: { targetMachineID, targetSessionID in
                isDisplayedSession(machineID: targetMachineID, sessionID: targetSessionID)
            },
            onBeginSelection: {
                guard isDisplayedSession(machineID: machineID, sessionID: sessionID) else {
                    return .blocked("This session is no longer active.")
                }
                return store.beginImageSelection(machineID: machineID, sessionID: sessionID)
            },
            onRegisterProviderTask: { token, task in
                store.registerImageProviderTask(task, for: token)
            },
            onReleaseSelection: { token in
                store.releaseImageAdmission(token)
            },
            onStageWithToken: { token, data, type in
                guard isDisplayedSession(machineID: machineID, sessionID: sessionID) else {
                    store.releaseImageAdmission(token)
                    return
                }
                await store.stageImage(admissionToken: token, data: data, sourceContentType: type)
            },
            imagePhaseForRoute: { targetRoute in
                store.imageAttachment(machineID: targetRoute.machineID, sessionID: targetRoute.sessionID).phase
            },
            onRetireInFlightStaging: { departingRoute in
                Task { @MainActor in
                    let phase = store.imageAttachment(
                        machineID: departingRoute.machineID,
                        sessionID: departingRoute.sessionID
                    ).phase
                    guard RemiMacPaneSessionCoordinator.shouldRetireInFlightStaging(phase: phase) else { return }
                    await store.cancelImageAttachment(
                        machineID: departingRoute.machineID,
                        sessionID: departingRoute.sessionID
                    )
                }
            },
            onCancel: {
                guard isDisplayedSession(machineID: machineID, sessionID: sessionID) else { return }
                await store.cancelImageAttachment(machineID: machineID, sessionID: sessionID)
            },
            onAddToDraft: {
                guard isDisplayedSession(machineID: machineID, sessionID: sessionID) else { return }
                await store.addStagedImageToDraft(machineID: machineID, sessionID: sessionID)
            },
            onClearStatus: { confirmed in
                guard isDisplayedSession(machineID: machineID, sessionID: sessionID) else { return }
                await store.dismissImageAttachment(
                    machineID: machineID,
                    sessionID: sessionID,
                    confirmedPossibleReference: confirmed
                )
            }
        )
    }

    @ViewBuilder private var notificationPermissionBanner: some View {
        if !dismissedNotificationPermission, questionNotifications || turnCompleteNotifications,
           notificationPermission.access == .notDetermined || notificationPermission.access == .denied {
            MacNotificationPermissionBanner(
                denied: notificationPermission.access == .denied,
                onEnable: {
                    if notificationPermission.access == .denied { notificationPermission.openSystemSettings() }
                    else { Task { await notificationPermission.request() } }
                },
                onDismiss: { dismissedNotificationPermission = true }
            )
        }
    }

    @ViewBuilder private var feedbackBanner: some View {
        if let message = notificationRouter.notice {
            RemiFeedbackBanner(message: message, tone: .error, onDismiss: { notificationRouter.notice = nil })
        } else if let message = store.latestOperationError ?? store.latestError?.message {
            RemiFeedbackBanner(message: message, tone: .error, onDismiss: store.clearLatestError)
        } else if let message = store.latestOperationNotice {
            RemiFeedbackBanner(message: message, tone: .information, onDismiss: store.clearLatestError)
        } else if let message = relayNotifications.notice {
            RemiFeedbackBanner(message: message, tone: .information, onDismiss: relayNotifications.clearNotice)
        } else if let message = store.relayNotificationNotice {
            RemiFeedbackBanner(message: message, tone: .information, onDismiss: store.clearRelayNotificationNotice)
        }
    }

    private var selectedMachine: MachineState? {
        store.machine(withIdentifier: selectedMachineID) ?? store.machines.first
    }

    private func presentNewSession(repository: String? = nil) {
        newSessionMachineID = selectedMachine?.id
        newSessionRepository = repository
        showingNewSession = true
    }

    /// Connected machines whose session list has loaded and has had the grace period to settle,
    /// the ones whose missing sessions really are gone.
    private var settledMachineIDs: Set<String> {
        let now = Date()
        return Set(store.machines.filter {
            $0.status == .connected && $0.hasLoadedSessions
                && RemiLastThreads.isSettled(connectedAt: connectedAt[$0.id], now: now)
        }.map(\.id))
    }

    private func usageAction(_ session: RemiSessionSummary) -> (() -> Void)? {
        RemiSessionProfileUsage(store: store, session: session)?.action { machineID, profileID in
            openedUsage = .init(machineID: machineID, profileID: profileID)
        }
    }

    private var boardDetail: some View {
        MacCommandCenter(
            sessions: allSessions,
            machines: machineSummaries,
            settledMachines: settledMachineIDs,
            questions: allQuestions,
            transcript: boardEntries,
            onAnswer: { answerFromInbox(machineID: $0, sessionID: $1, questionID: $2, value: $3) },
            onSubmit: { submitFromInbox(machineID: $0, sessionID: $1, questionID: $2, selections: $3) },
            onCancel: { cancelFromInbox(machineID: $0, sessionID: $1, questionID: $2) },
            onOpen: openFromBoard,
            onSend: { await send($1, to: $0) },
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
        .navigationTitle("Board")
        .toolbar {
            ToolbarItem {
                Button {
                    presentNewSession()
                } label: {
                    Label("New session", systemImage: "plus")
                }
                .help("Start a new session (Command-N)")
                .disabled(sessionCreationMachines.isEmpty)
            }
        }
    }

    private func openFromBoard(_ session: RemiSessionSummary) {
        showingBoard = false
        showingInbox = false
        pendingResume = nil
        notificationDestination = nil
        selectedMachineID = session.machineID
        selectedSessionID = session.id
        preferredCompactColumn = .detail
    }

    private func send(_ intent: SessionSendIntent, to session: RemiSessionSummary) async -> Bool {
        let binding = store.machine(withIdentifier: session.machineID)?.sessions
            .first { $0.sessionId == session.id }?.claudeSessionId
        return await store.send(intent, claudeSessionId: binding)
    }

    private var boardRow: some View {
        Label("Board", systemImage: "square.grid.2x2")
            .badge(allSessions.count { $0.status == .needsYou })
            .tag(RemiMacSidebarSelection.board)
    }

    private var inboxRow: some View {
        let count = RemiInboxPresentation.waitingCount(in: store)
        return Label("Inbox", systemImage: "tray")
            .badge(count)
            .tag(RemiMacSidebarSelection.inbox)
            .accessibilityLabel(RemiInboxPresentation.inboxAccessibilityLabel(waitingCount: count))
    }

    private var sidebarSelection: Binding<RemiMacSidebarSelection?> {
        Binding(
            get: {
                RemiMacSidebarSelection.resolve(
                    showsInbox: showingInbox, machineID: selectedMachineID, showsBoard: showingBoard
                )
            },
            set: { newValue in
                if newValue == .board {
                    showingBoard = true
                    showingInbox = false
                    return
                }
                if newValue == .inbox {
                    showInbox()
                    return
                }
                showingInbox = false
                showingBoard = false
                machineSelection.wrappedValue = newValue?.machineID
            }
        )
    }

    private func navigateToNotification(_ destination: RemiNavigationDestination) {
        pendingResume = nil
        showingInbox = false
        showingBoard = false
        notificationDestination = destination
        selectedMachineID = destination.machineID
        selectedSessionID = destination.sessionID
        preferredCompactColumn = .detail
        store.ensureTranscript(machineID: destination.machineID, sessionId: destination.agentID ?? destination.sessionID)
    }

    /// Opens a card's conversation: switches machine and session by their qualified key, and
    /// focuses the card, the same way a notification tap does.
    private func openFromInbox(_ target: RemiInboxPresentation.OpenTarget, questionID: String) {
        showingInbox = false
        showingBoard = false
        pendingResume = nil
        notificationDestination = RemiNavigationDestination(
            machineID: target.machineID,
            sessionID: target.sessionID,
            questionID: questionID,
            agentID: target.conversationID
        )
        selectedMachineID = target.machineID
        selectedSessionID = target.sessionID
        preferredCompactColumn = .detail
        store.ensureTranscript(
            machineID: target.machineID,
            sessionId: target.conversationID ?? target.sessionID
        )
    }

    private func rawQuestion(machineID: String, sessionID: String, questionID: String) -> QuestionMessage? {
        store.machine(withIdentifier: machineID)?.question(sessionID: sessionID, questionID: questionID)
    }

    private func answerFromInbox(machineID: String, sessionID: String, questionID: String, value: String) {
        store.answer(
            machineID: machineID,
            sessionId: sessionID,
            questionId: questionID,
            answer: value,
            claudeSessionId: rawQuestion(machineID: machineID, sessionID: sessionID, questionID: questionID)?.claudeSessionId
        )
    }

    private func submitFromInbox(
        machineID: String,
        sessionID: String,
        questionID: String,
        selections: [RemiQuestionStepSelection]
    ) {
        store.answer(
            machineID: machineID,
            sessionId: sessionID,
            questionId: questionID,
            answer: "",
            claudeSessionId: rawQuestion(machineID: machineID, sessionID: sessionID, questionID: questionID)?.claudeSessionId,
            selections: selections.compactMap { selection in
                guard let questionIndex = Int(selection.stepID) else { return nil }
                return AnswerSelection(
                    questionIndex: questionIndex,
                    optionIndices: selection.optionIDs.compactMap(Int.init).sorted(),
                    text: selection.text
                )
            }
        )
    }

    private func cancelFromInbox(machineID: String, sessionID: String, questionID: String) {
        store.answer(
            machineID: machineID,
            sessionId: sessionID,
            questionId: questionID,
            answer: "",
            claudeSessionId: rawQuestion(machineID: machineID, sessionID: sessionID, questionID: questionID)?.claudeSessionId,
            cancel: true
        )
    }

    private var machineSelection: Binding<String?> {
        Binding(
            get: { selectedMachineID.isEmpty ? nil : selectedMachineID },
            set: { newValue in
                let next = newValue ?? ""
                guard next != selectedMachineID else { return }
                selectedMachineID = next
                selectedSessionID = ""
                preferredCompactColumn = next.isEmpty ? .sidebar : .content
                pendingResume = nil
                notificationDestination = nil
                reconcileNavigation()
            }
        )
    }

    private var sessionSelection: Binding<String?> {
        Binding(
            get: { selectedSessionID.isEmpty ? nil : selectedSessionID },
            set: {
                autoSelected = nil
                selectedSessionID = $0 ?? ""
                preferredCompactColumn = selectedSessionID.isEmpty ? .content : .detail
                if pendingResume?.machineID != selectedMachineID
                    || pendingResume?.sessionID != selectedSessionID {
                    pendingResume = nil
                }
                notificationDestination = nil
            }
        )
    }

    private var connectedMachineIDs: [String] {
        store.machines.filter { $0.status == .connected }.map(\.id)
    }

    private func isSettled(_ machine: MachineState?) -> Bool {
        guard let machine else { return false }
        return RemiLastThreads.isSettled(connectedAt: connectedAt[machine.id], now: Date())
    }

    private var navigationSnapshot: [[String]] {
        store.machines.map { machine in
            [machine.id, machine.hasLoadedSessions ? "loaded" : "loading"]
                + machine.sessions.map(\.sessionId)
        }
    }

    private func reconcileNavigation() {
        if let destination = notificationDestination {
            guard let machine = store.machine(withIdentifier: destination.machineID) else {
                return
            }
            selectedMachineID = machine.id
            guard machine.hasLoadedSessions else { return }
            selectedSessionID = machine.activeSessions.contains(where: { $0.sessionId == destination.sessionID })
                ? destination.sessionID : ""
            preferredCompactColumn = RemiMacCompactDestination.resolve(
                hasMachine: true,
                hasSession: !selectedSessionID.isEmpty
            ).column
            return
        }
        if store.machine(withIdentifier: selectedMachineID) == nil {
            selectedMachineID = store.machines.first?.id ?? ""
        }
        guard selectedMachine?.hasLoadedSessions == true else { return }
        switch RemiLastThreads(storage: lastThreadsStorage).resolve(
            machineID: selectedMachineID,
            current: selectedSessionID,
            available: selectedMachine?.sessions.map(\.sessionId) ?? [],
            settled: isSettled(selectedMachine)
        ) {
        case .open(let sessionID): selectedSessionID = sessionID
        case .fallback(let sessionID):
            if sessionID != selectedSessionID {
                autoSelected = (machineID: selectedMachineID, sessionID: sessionID)
            }
            selectedSessionID = sessionID
        case .clear:
            autoSelected = nil
            selectedSessionID = ""
        case .wait: break
        }
        preferredCompactColumn = RemiMacCompactDestination.resolve(
            hasMachine: selectedMachine != nil,
            hasSession: !selectedSessionID.isEmpty
        ).column
    }

    private var sessionCreationMachines: [MachineState] {
        store.machines.filter { $0.status == .connected }
    }

    private var machineSummaries: [RemiMachineSummary] {
        store.machines.map(machinePresentation)
    }

    private var machineLabels: [String: String] {
        RemiMachineStripPresentation.uniqueLabels(for: machineSummaries)
    }

    private func machinePresentation(_ machine: MachineState) -> RemiMachineSummary {
        RemiMachineSummary(
            id: machine.id,
            machineIdentityID: machine.machineDescriptor?.id,
            name: machine.displayName,
            address: machine.endpoint.displayAddress,
            reachability: reachability(machine.status),
            transport: machine.isSecureProfile ? .secure
                : machine.endpoint.relayPin != nil ? .relay
                : isLoopback(machine.endpoint.host) ? .local : .direct,
            sessionCount: machine.activeSessions.count,
            openQuestionCount: machine.questions.count,
            hasCurrentSessionList: machine.hasCurrentSessionList
        )
    }

    private func reachability(_ status: MachineConnectionStatus) -> RemiMachineReachability {
        switch status {
        case .connected: .connected
        case .connecting: .connecting
        case .waitingForApproval, .waitingForRelayConfirmation: .waitingForApproval
        case .disconnected, .unavailable: .unreachable
        }
    }

    private func isLoopback(_ host: String) -> Bool {
        ["127.0.0.1", "::1", "localhost"].contains(host.lowercased())
    }

    private func toggleMachineColumn() {
        applyColumnLayout(currentColumnLayout.togglingMachines())
    }

    private func selectMachine(_ machineID: String) {
        showingInbox = false
        showingBoard = false
        machineSelection.wrappedValue = machineID
    }

    private var selectedRecovery: RemiMachineRecoveryState {
        guard let machine = selectedMachine else { return .none }
        return .resolve(status: machine.status, isRelay: machine.endpoint.relayPin != nil)
    }

    private var commandAvailability: RemiMacCommandAvailability {
        RemiMacCommandAvailability(
            machineCount: store.machines.count,
            needsYouSessionCount: allSessions.count { $0.status == .needsYou },
            sessionListCount: showingInbox ? 0 : visibleSessions.count,
            reconnect: RemiMacCommandAvailability.Reconnect.resolve(recovery: selectedRecovery),
            showsInbox: showingInbox || showingBoard,
            hasSelectedMachine: selectedMachine != nil && !showingInbox
        )
    }

    /// The Inbox lives in the middle column, so a conversation-only layout gives the columns back.
    private func showInbox() {
        showingInbox = true
        showingBoard = false
        applyColumnLayout(currentColumnLayout.revealingNavigation())
        preferredCompactColumn = .content
    }

    private var workspaceActions: MacWorkspaceActions {
        MacWorkspaceActions(
            availability: commandAvailability,
            goToInbox: showInbox,
            jump: { showingJump = true },
            nextNeedsYou: { jumpToNeedsYou(offset: 1) },
            previousNeedsYou: { jumpToNeedsYou(offset: -1) },
            moveMachine: { moveMachineSelection(offset: $0) },
            reconnect: reconnectSelectedMachine,
            showProfiles: {
                if let machine = selectedMachine { openProfiles(for: machine.id) }
            },
            canCreateSession: !sessionCreationMachines.isEmpty,
            newSession: { presentNewSession() },
            addMachine: { showingAddMachine = true },
            toggleMachines: toggleMachineColumn,
            toggleSessions: toggleSessionColumn,
            canFocusConversation: !selectedSessionID.isEmpty,
            focusConversation: focusConversation
        )
    }

    /// Opens the next (or previous) session that needs the person on any machine, by its
    /// machine-qualified key, so the same session id on two machines stays two targets.
    private func jumpToNeedsYou(offset: Int) {
        let current = showingInbox || selectedSessionID.isEmpty ? nil
            : RemiSessionKey(machineID: selectedMachineID, sessionID: selectedSessionID)
        guard let target = RemiNeedsYouJump.target(
            from: current,
            sessions: allSessions,
            machineOrder: store.machines.map(\.id),
            offset: offset
        ) else { return }
        showingInbox = false
        showingBoard = false
        pendingResume = nil
        notificationDestination = nil
        selectedMachineID = target.machineID
        selectedSessionID = target.sessionID
        preferredCompactColumn = .detail
    }

    private func reconnectSelectedMachine() {
        guard let machine = selectedMachine,
              let action = RemiMacCommandAvailability.Reconnect.resolve(recovery: selectedRecovery)
        else { return }
        switch action {
        case .connection: store.retryConnection(for: machine.endpoint)
        case .approval: store.retryApproval(for: machine.endpoint)
        }
    }

    private func openProfiles(for machineID: String) {
        MacProfilesNavigation.shared.openProfiles(machineID: machineID)
        openSettings()
    }

    private func moveMachineSelection(offset: Int) {
        guard let next = RemiOrderedSelection.shifted(
            selection: selectedMachineID,
            orderedIDs: store.machines.map(\.id),
            offset: offset
        ) else { return }
        selectMachine(next)
    }

    private func toggleSessionColumn() {
        applyColumnLayout(currentColumnLayout.togglingNavigation())
    }

    private func focusConversation() {
        guard !selectedSessionID.isEmpty else { return }
        preferredCompactColumn = .detail
        let expanded = columnVisibility == .detailOnly ? expandedColumnVisibility : columnVisibility
        applyColumnLayout(RemiMacColumnLayout(
            visibility: .detailOnly,
            expandedVisibility: expanded
        ))
    }

    private var currentColumnLayout: RemiMacColumnLayout {
        RemiMacColumnLayout(
            visibility: columnVisibility,
            expandedVisibility: expandedColumnVisibility
        )
    }

    /// The draft of a session, one object for its Board tile and its conversation in every window
    /// (`MachineStore.drafts`). They live in memory, exact; scene storage only mirrors them, after a
    /// short pause, so typing does not rewrite the stored state on every keystroke and a
    /// re-created conversation never reads back a shorter copy of what is on screen.
    private func draft(of session: RemiSessionSummary) -> SessionDraft {
        store.drafts[store.sessionKey(machineID: session.machineID, sessionID: session.id)]
    }

    private func restoreDrafts() {
        guard !draftBox.isLoaded else { return }
        draftBox.isLoaded = true
        draftBox.drafts = RemiSessionDrafts(storageValue: draftsStorage)
        for (key, text) in draftBox.drafts.all {
            store.drafts.restore(text, for: MachineSessionKey(machineID: key.machineID, sessionID: key.sessionID))
        }
    }

    private func scheduleDraftFlush() {
        draftFlush?.cancel()
        draftFlush = Task {
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled else { return }
            flushDrafts()
        }
    }

    private func flushDrafts() {
        draftFlush?.cancel()
        // Before the first restore the stored drafts are the only copy.
        guard draftBox.isLoaded else { return }
        draftBox.drafts = draftBox.drafts.mirroring(Dictionary(uniqueKeysWithValues: store.drafts.texts.map {
            (RemiSessionKey(machineID: $0.key.machineID, sessionID: $0.key.sessionID), $0.value)
        }))
        draftsStorage = draftBox.drafts.storageValue
    }

    /// Reopens the columns the way this window left them, then checks they still make sense.
    private func restoreColumnLayout() {
        guard let layout = RemiMacColumnLayout(storageValue: columnLayoutStorage) else { return }
        applyColumnLayout(layout)
        validateColumnLayout()
    }

    /// A conversation-only layout needs its session. Before the machine's list loads the
    /// session is assumed to exist; once it loads, a missing session brings the columns back.
    private func validateColumnLayout() {
        let exists: Bool
        if selectedMachine?.hasLoadedSessions == true {
            exists = visibleSessions.contains { $0.id == selectedSessionID }
        } else {
            exists = !selectedSessionID.isEmpty
        }
        let validated = currentColumnLayout.validated(sessionExists: exists)
        if validated != currentColumnLayout { applyColumnLayout(validated) }
    }

    private func applyColumnLayout(_ layout: RemiMacColumnLayout) {
        columnVisibility = layout.visibility
        expandedColumnVisibility = layout.expandedVisibility
    }

    private var visibleSessions: [RemiSessionSummary] {
        guard let machine = selectedMachine else { return [] }
        return sessionSummaries(for: machine)
    }

    private var allSessions: [RemiSessionSummary] {
        store.machines.flatMap(sessionSummaries(for:))
    }

    private func sessionSummaries(for machine: MachineState) -> [RemiSessionSummary] {
        machine.sessions.filter { $0.source == "daemon" || $0.canResume == true }.map { session in
            let questionCount = machine.questions.count { $0.sessionId == session.sessionId }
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
                    ? (questionCount > 0 ? .needsYou : RemiSessionStatus(activityStatus: machine.activityStatus(for: session))
                        .whileMachine(connected: machine.status == .connected))
                    : .offline,
                lastMessage: session.lastMessage,
                openQuestionCount: questionCount,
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

    private func resume(_ session: RemiSessionSummary) {
        guard let machine = store.machine(withIdentifier: session.machineID) else { return }
        selectedMachineID = machine.id
        selectedSessionID = session.id
        pendingResume = ResumeSessionKey(machineID: machine.id, sessionID: session.id)
        store.resumeSession(on: machine.endpoint, sessionId: session.id)
    }

    private var allQuestions: [RemiQuestionCardModel] {
        let active = store.machines.flatMap { machine in
            machine.questions.map { questionPresentation($0, machine: machine) }
        }
        let resolved: [RemiQuestionCardModel] = store.recentlyResolvedQuestions.compactMap { record in
            guard let machine = store.machine(withIdentifier: record.machineID) else { return nil }
            return questionPresentation(
                record.message,
                machine: machine,
                state: .resolvedElsewhere(resolutionSource(record.resolvedBy))
            )
        }
        return active + resolved
    }

    private func questions(for sessionId: String) -> [RemiQuestionCardModel] {
        guard let machine = selectedMachine else { return [] }
        let active = machine.questions.filter { $0.sessionId == sessionId }.map { message in
            questionPresentation(message, machine: machine)
        }
        let resolved: [RemiQuestionCardModel] = store.recentlyResolvedQuestions.compactMap { record in
            guard record.machineID == machine.id, record.message.sessionId == sessionId else {
                return nil
            }
            return questionPresentation(
                record.message,
                machine: machine,
                state: .resolvedElsewhere(resolutionSource(record.resolvedBy))
            )
        }
        return active + resolved
    }

    private func questionPresentation(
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
                sessionName: sessionSummaries(for: machine).first(where: { $0.id == message.sessionId })?.name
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
                                role: .neutral,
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

    private func transcript(machineID: String, sessionID: String) -> [RemiTranscriptEntry] {
        let confirmed = confirmedTranscript(machineID: machineID, sessionID: sessionID)
        // Pending entries follow every confirmed entry, so an agent reply that arrives before
        // the echo of an earlier message shows above that message.
        return confirmed + pendingEntries(machineID: machineID, sessionID: sessionID)
    }

    private func confirmedTranscript(machineID: String, sessionID: String) -> [RemiTranscriptEntry] {
        let key = store.sessionKey(machineID: machineID, sessionID: sessionID)
        return (store.transcriptsBySession[key]?.entries ?? [])
            .compactMap(transcriptEntry)
    }

    private func pendingEntries(machineID: String, sessionID: String) -> [RemiTranscriptEntry] {
        store.outgoingMessages(machineID: machineID, sessionID: sessionID).map {
            RemiTranscriptEntry(outgoing: $0, putBack: store.putBackState(of: $0))
        }
    }

    /// The latest of a session's conversation, for its tile on the board.
    private func boardEntries(_ session: RemiSessionSummary) -> [RemiTranscriptEntry] {
        let key = store.sessionKey(machineID: session.machineID, sessionID: session.id)
        let confirmed = (store.transcriptsBySession[key]?.suffix(60) ?? [])
            .compactMap(transcriptEntry)
        return confirmed + pendingEntries(machineID: session.machineID, sessionID: session.id)
    }

    /// The shared display model (M2 sender attribution included), the same one the iPhone uses.
    private func transcriptEntry(_ message: TranscriptContentMessage) -> RemiTranscriptEntry? {
        RemiTranscriptEntry(transcript: message)
    }

    /// Take over or hand back a delegated worker (M2). The store settles it from the result; a
    /// lost or uncertain outcome reads the state again and never retries.
    private func requestSubagentControl(_ session: RemiSessionSummary, _ action: SubagentControlAction) {
        Task { await store.requestSubagentControl(machineID: session.machineID, sessionID: session.id, action: action) }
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

}

/// Holds the live drafts outside view state: typing updates it without redrawing the window.
@MainActor
private final class MacDraftBox {
    var drafts = RemiSessionDrafts()
    var isLoaded = false
}

private struct MacSessionsColumn: View {
    let machine: MachineState?
    let sessions: [RemiSessionSummary]
    @Binding var selection: String?
    let publicIdentity: PublicClientIdentity
    let onResume: (RemiSessionSummary) -> Void
    let onRetryApproval: (MachineEndpoint) -> Void
    let onRetryConnection: (MachineEndpoint) -> Void
    let onNewSession: () -> Void
    let onNewSessionHere: (String) -> Void
    let onTerminate: (RemiSessionSummary) -> Void
    /// What "Show Usage" does for a session; nil where its badge opens no usage.
    var usageAction: (RemiSessionSummary) -> (() -> Void)? = { _ in nil }

    var body: some View {
        Group {
            if let machine, shouldShowSessions(machine) {
                if sessions.isEmpty {
                    MacNoSessionsState(onNewSession: onNewSession)
                } else {
                    MacSessionList(
                        machineID: machine.id,
                        hasCurrentSessionList: machine.hasCurrentSessionList && machine.status == .connected,
                        sessions: sessions,
                        selection: $selection,
                        onResume: onResume,
                        onNewSessionHere: onNewSessionHere,
                        onTerminate: onTerminate,
                        usageAction: usageAction
                    )
                }
            } else if let machine {
                MacMachineConnectionState(
                    machine: machine,
                    publicIdentity: publicIdentity,
                    onRetryApproval: { onRetryApproval(machine.endpoint) },
                    onRetryConnection: { onRetryConnection(machine.endpoint) }
                )
            } else {
                ContentUnavailableView("Select a machine", systemImage: "desktopcomputer")
            }
        }
    }

    private func shouldShowSessions(_ machine: MachineState) -> Bool {
        machine.hasLoadedSessions && machine.status == .connected
    }
}

private struct MacSessionList: View {
    let machineID: String
    var hasCurrentSessionList: Bool = true
    let sessions: [RemiSessionSummary]
    @Binding var selection: String?
    let onResume: (RemiSessionSummary) -> Void
    let onNewSessionHere: (String) -> Void
    let onTerminate: (RemiSessionSummary) -> Void
    var usageAction: (RemiSessionSummary) -> (() -> Void)? = { _ in nil }
    @State private var searchText = ""
    @State private var scope = RemiSessionScope.all
    @State private var profileFilter = RemiProfileFilterState()
    @State private var expandedWorkspaces: Set<String> = []
    @State private var workspacesSeenNeedingYou: Set<String> = []
    @State private var pendingTermination: RemiSessionSummary?

    var body: some View {
        List(selection: $selection) {
            if !activeWorkspaces.isEmpty {
                Section("Active") {
                    ForEach(activeWorkspaces) { workspace in
                        workspaceGroup(workspace)
                    }
                }
            }

            if !recentWorkspaces.isEmpty {
                // Every workspace without a live session. The rows in the list do not depend on what is
                // selected: adding or removing a workspace when the selection moved left the
                // outline list drawing the open session over the wrong row.
                Section("Recent") {
                    ForEach(recentWorkspaces) { workspace in
                        workspaceGroup(workspace)
                    }
                }
            }

            if activeWorkspaces.isEmpty && recentWorkspaces.isEmpty {
                ContentUnavailableView {
                    Label(emptyTitle, systemImage: "line.3.horizontal.decrease.circle")
                } description: {
                    Text(emptyDescription)
                } actions: {
                    if scope != .all || !searchText.isEmpty || profileFilter.selection != nil {
                        Button("Show all sessions", action: resetFilters)
                    }
                }
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                MacSessionTriageBar(scope: $scope, sessions: sessions)
                let options = profileOptions
                if !options.isEmpty || profileFilter.goneNotice != nil {
                    RemiProfileFilterChip(
                        options: options,
                        selection: profileFilter.binding(options: options),
                        goneNotice: profileFilter.goneNotice,
                        onDismissGoneNotice: { profileFilter.dismissGoneNotice() }
                    )
                    .padding(.horizontal, RemiTheme.Spacing.m)
                    .padding(.bottom, RemiTheme.Spacing.xs)
                }
            }
        }
        .searchable(text: $searchText, prompt: "Search sessions")
        .focusedSceneValue(
            \.macSessionNavigation,
            filteredSessions.isEmpty ? nil : MacSessionNavigationActions(move: { moveSelection(offsetBy: $0) })
        )
        .onAppear {
            expandSelectedWorkspace()
            expandWorkspacesNewlyNeedingYou()
        }
        .onChange(of: machineID) { _, _ in
            searchText = ""
            scope = .all
            profileFilter.reset()
            expandedWorkspaces.removeAll()
            workspacesSeenNeedingYou.removeAll()
            expandSelectedWorkspace()
            expandWorkspacesNewlyNeedingYou()
        }
        .onChange(of: profileOptions.map(\.key)) { _, _ in
            if hasCurrentSessionList { profileFilter.reconcile(options: profileOptions) }
        }
        .onChange(of: hasCurrentSessionList) { _, current in
            if current { profileFilter.reconcile(options: profileOptions) }
        }
        .onChange(of: selection) { _, _ in expandSelectedWorkspace() }
        // Against every session, not the filtered ones: typing in the search field or choosing a
        // filter must not swap the conversation that is open. It changes only when the open
        // session is gone.
        .onChange(of: sessions.map(\.id)) { _, ids in
            if hasCurrentSessionList { profileFilter.reconcile(options: profileOptions) }
            selection = RemiSessionTriage.reconciledSelection(
                selection: selection,
                visibleSessionIDs: ids
            )
        }
        .onChange(of: workspaces.map { "\($0.id):\($0.needsAttention)" }) { _, _ in
            expandWorkspacesNewlyNeedingYou()
        }
        .confirmationDialog(
            "Exit \(pendingTermination?.name ?? "session")?",
            isPresented: Binding(
                get: { pendingTermination != nil },
                set: { if !$0 { pendingTermination = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button("Exit session", role: .destructive) {
                guard let session = pendingTermination else { return }
                onTerminate(session)
                pendingTermination = nil
            }
            Button("Cancel", role: .cancel) { pendingTermination = nil }
        } message: {
            Text("The agent process and its Remi session will close. Its transcript remains available for later review.")
        }
    }

    private var profileOptions: [RemiProfileFilterOption] {
        RemiProfileFilter.options(in: sessions, machineKey: machineID)
    }

    private var filteredSessions: [RemiSessionSummary] {
        RemiSessionTriage.filtered(
            sessions: sessions,
            scope: scope,
            query: searchText,
            profileKey: profileFilter.selection
        )
    }

    private var workspaces: [MacSessionWorkspace] {
        Dictionary(grouping: filteredSessions) { session in
            "\(session.machineID)|\(session.projectPath)"
        }
        .values
        .compactMap(MacSessionWorkspace.init(sessions:))
        .sorted { lhs, rhs in
            if lhs.priority != rhs.priority { return lhs.priority < rhs.priority }
            return (lhs.lastActivity ?? "") > (rhs.lastActivity ?? "")
        }
    }

    private var activeWorkspaces: [MacSessionWorkspace] {
        workspaces.filter(\.hasLiveSessions)
    }

    private var recentWorkspaces: [MacSessionWorkspace] {
        workspaces.filter { !$0.hasLiveSessions }
    }

    private func workspaceGroup(_ workspace: MacSessionWorkspace) -> some View {
        let isExpanded = workspaceExpansionBinding(workspace)
        return DisclosureGroup(isExpanded: isExpanded) {
            ForEach(workspace.sessions) { session in
                sessionRow(session)
            }
            workspaceFooter(workspace)
        } label: {
            MacWorkspaceGroupLabel(
                workspace: workspace,
                isExpanded: isExpanded.wrappedValue,
                onToggle: { toggle(workspace) }
            )
                .contentShape(.rect)
                // A click opens a closed project and shows its latest session (the most urgent,
                // then the most recent), or closes an open one. The project row itself is never
                // highlighted: the highlight is the open session.
                .onTapGesture { toggle(workspace) }
                .selectionDisabled()
        }
        .contextMenu { workspaceActions(workspace) }
    }

    /// Under the project's sessions: a new session in this project, and the rest of its actions.
    private func workspaceFooter(_ workspace: MacSessionWorkspace) -> some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            Button {
                onNewSessionHere(workspace.projectPath)
            } label: {
                Label("New session", systemImage: "plus")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.borderless)
            .help("New session in \(workspace.project)")

            Spacer(minLength: 0)

            Menu {
                workspaceActions(workspace)
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(.secondary)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("More actions for \(workspace.project)")
            .accessibilityLabel("More actions for \(workspace.project)")
        }
        .padding(.leading, RemiTheme.Spacing.s)
        .padding(.vertical, RemiTheme.Spacing.xxs)
        .selectionDisabled()
    }

    @ViewBuilder
    private func workspaceActions(_ workspace: MacSessionWorkspace) -> some View {
        Button("New session here", systemImage: "plus") {
            onNewSessionHere(workspace.projectPath)
        }
        Button("Copy directory", systemImage: "doc.on.doc") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(workspace.projectPath, forType: .string)
        }
    }

    private func sessionRow(_ session: RemiSessionSummary) -> some View {
        MacSessionListRow(session: session, onResume: { onResume(session) })
            // Indented behind a thin rule, so the sessions belong to the project above them.
            .padding(.leading, RemiTheme.Spacing.s)
            .background(alignment: .leading) {
                Rectangle()
                    .fill(.quaternary)
                    .frame(width: 2)
                    .padding(.vertical, 2)
            }
            .tag(session.id)
            .contextMenu {
                if session.canResume {
                    Button("Resume session", systemImage: "play.fill") {
                        onResume(session)
                    }
                    .disabled(session.isResuming)
                }
                if let showUsage = usageAction(session) { RemiShowUsageButton(action: showUsage) }
                Button("Copy directory", systemImage: "folder") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(session.projectPath, forType: .string)
                }
                Button("Copy session ID", systemImage: "doc.on.doc") {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(session.id, forType: .string)
                }
                if session.canTerminate {
                    Divider()
                    Button("Exit session", systemImage: "xmark.circle", role: .destructive) {
                        pendingTermination = session
                    }
                }
            }
    }

    private func toggle(_ workspace: MacSessionWorkspace) {
        // While searching every project is open, so a click only shows its latest session.
        guard searchText.isEmpty else {
            if let latest = workspace.sessions.first { selection = latest.id }
            return
        }
        guard !expandedWorkspaces.contains(workspace.id) else {
            expandedWorkspaces.remove(workspace.id)
            return
        }
        // Expand first and select on the next turn. Selecting a session in the same update that
        // reveals it asked the outline list to highlight a row that did not exist yet, and it
        // drew the highlight over the wrong row.
        expandedWorkspaces.insert(workspace.id)
        guard let latest = workspace.sessions.first else { return }
        Task { @MainActor in selection = latest.id }
    }

    private func workspaceExpansionBinding(_ workspace: MacSessionWorkspace) -> Binding<Bool> {
        Binding(
            get: { !searchText.isEmpty || expandedWorkspaces.contains(workspace.id) },
            set: { expanded in
                guard searchText.isEmpty else { return }
                if expanded {
                    expandedWorkspaces.insert(workspace.id)
                } else {
                    expandedWorkspaces.remove(workspace.id)
                }
            }
        )
    }

    /// Shows the open session: expands its workspace when the selection moves into it. Not on
    /// every list change, so a workspace the person collapsed stays collapsed.
    private func expandSelectedWorkspace() {
        for workspace in workspaces where workspace.sessions.contains(where: { $0.id == selection }) {
            expandedWorkspaces.insert(workspace.id)
        }
    }

    /// Expands a workspace the first time it needs the person, and not again until it has stopped
    /// needing them, so a collapse the person chose is not undone by the next list update.
    private func expandWorkspacesNewlyNeedingYou() {
        let needing = Set(workspaces.filter(\.needsAttention).map(\.id))
        expandedWorkspaces.formUnion(needing.subtracting(workspacesSeenNeedingYou))
        workspacesSeenNeedingYou = needing
    }

    private func moveSelection(offsetBy offset: Int) {
        // The order on screen: active workspaces, then the recent ones that are shown.
        let orderedIDs = (activeWorkspaces + recentWorkspaces).flatMap { $0.sessions.map(\.id) }
        // No match must never deselect: with nothing visible the selection stays.
        guard !orderedIDs.isEmpty else { return }
        selection = RemiOrderedSelection.shifted(
            selection: selection,
            orderedIDs: orderedIDs,
            offset: offset
        )
    }

    private var emptyTitle: String {
        if let option = profileFilter.selection.flatMap({ key in profileOptions.first { $0.key == key } }),
           searchText.isEmpty {
            return RemiProfileFilter.emptyMessage(for: option)
        }
        return searchText.isEmpty ? "No sessions in this view" : "No matching sessions"
    }

    private var emptyDescription: String {
        if !searchText.isEmpty { return "Try another search or show all sessions." }
        return "Choose another session filter to see more work."
    }

    private func resetFilters() {
        searchText = ""
        scope = .all
        profileFilter.select(nil, options: profileOptions)
    }
}

/// The detail pane while the Inbox shows: the cards are in the middle column, so this says what
/// to do next and, when something waits, opens its conversation in one step.
private struct MacInboxDetailState: View {
    let needsYouSessionCount: Int
    let onOpenNext: () -> Void

    var body: some View {
        ContentUnavailableView {
            Label("Inbox", systemImage: "tray")
        } description: {
            if needsYouSessionCount > 0 {
                Text("Answer a request in the list, or open its conversation to read more.")
            } else {
                Text("Nothing is waiting. Choose a session from a machine to read it.")
            }
        } actions: {
            if needsYouSessionCount > 0 {
                Button("Open the next conversation that needs you", action: onOpenNext)
                    .buttonStyle(.glassProminent)
                    .tint(RemiTheme.Color.accentFill)
            }
        }
    }
}

private struct MacSessionTriageBar: View {
    @Binding var scope: RemiSessionScope
    let sessions: [RemiSessionSummary]

    var body: some View {
        Picker("Show", selection: $scope) {
            ForEach(RemiSessionScope.allCases, id: \.self) { option in
                Text(label(option)).tag(option)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .padding(.horizontal, RemiTheme.Spacing.m)
        .padding(.vertical, RemiTheme.Spacing.xs)
        .accessibilityLabel("Show sessions")
        .help("Show every session, only those that need you, live ones, or stored ones")
    }

    /// Only the group that asks for the person's attention carries a count.
    private func label(_ scope: RemiSessionScope) -> LocalizedStringResource {
        switch scope {
        case .all: "All"
        case .needsYou:
            scope.count(in: sessions) > 0 ? "Needs you \(scope.count(in: sessions))" : "Needs you"
        case .live: "Live"
        case .stored: "Stored"
        }
    }
}

private typealias MacSessionWorkspace = RemiWorkspaceGroup

private struct MacWorkspaceGroupLabel: View {
    let workspace: MacSessionWorkspace
    /// Whether the workspace's sessions are showing. When they are, each carries its own status.
    let isExpanded: Bool
    let onToggle: () -> Void

    var body: some View {
        let summary = workspace.rowSummary(isExpanded: isExpanded)
        // Baseline alignment keeps the title level with the badge's text.
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
            Label {
                Text(workspace.project)
            } icon: {
                // Neutral, so the list's color is the status, not a row of blue folders.
                Image(systemName: "folder").foregroundStyle(.secondary)
            }
            .font(.body.weight(.medium))
            .lineLimit(1)

            Spacer(minLength: RemiTheme.Spacing.xs)

            if let questionCount = summary.questionCount {
                RemiQuestionCountBadge(count: questionCount)
            } else {
                // A single session needs no count; the folder path is in the tooltip and the
                // conversation header.
                if let countText = summary.countText {
                    Text(countText)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                // Rightmost, so the badge lines up from one project to the next.
                if summary.showsWorking {
                    RemiStatusBadge(status: .working)
                }
            }
        }
        // Space above, so a project reads as a heading over its sessions, not another row.
        .padding(.vertical, RemiTheme.Spacing.xs)
        .padding(.top, RemiTheme.Spacing.xs)
        .help(workspace.projectPath)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(workspace.accessibilityLabel())
        .accessibilityHint("Opens or closes the project and shows its latest session.")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: isExpanded ? "Close project" : "Open project", onToggle)
    }
}

private struct MacSessionListRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let session: RemiSessionSummary
    let onResume: () -> Void

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: RemiTheme.Spacing.s))
            : AnyLayout(HStackLayout(alignment: .center, spacing: RemiTheme.Spacing.s))

        layout {
            MacCompactSessionRow(session: session)
                .frame(maxWidth: .infinity, alignment: .leading)
                .layoutPriority(1)
            if session.canResume {
                Button(action: onResume) {
                    if session.isResuming {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("Resume", systemImage: "play.fill")
                            .labelStyle(.iconOnly)
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(session.isResuming)
                .accessibilityLabel(session.isResuming ? "Resuming session" : "Resume session")
                .help(session.isResuming ? "Resuming session" : "Resume session")
            }
        }
    }
}

private struct MacCompactSessionRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let session: RemiSessionSummary

    var body: some View {
        HStack(alignment: .top, spacing: RemiTheme.Spacing.xs) {
            RoundedRectangle(cornerRadius: 2)
                .fill(session.status == .needsYou ? RemiTheme.Color.attention : .clear)
                .frame(width: 3)

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                        Text(session.displayTitle)
                            .font(.body.weight(.semibold))
                        RemiStatusBadge(status: session.status)
                    }
                } else {
                    HStack(spacing: RemiTheme.Spacing.xs) {
                        Text(session.displayTitle)
                            .font(.body.weight(.semibold))
                            .lineLimit(1)
                        Spacer(minLength: RemiTheme.Spacing.xs)
                        RemiStatusBadge(status: session.status)
                    }
                }

                if let lastMessage = session.lastMessage, !lastMessage.isEmpty {
                    Text(lastMessage)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
                }

                HStack(spacing: RemiTheme.Spacing.xs) {
                    Text(RemiHarnessDisplay.name(session.harness))
                        .font(.caption2.weight(.semibold))
                        .textCase(.uppercase)

                    if session.canResume {
                        Text(storedSessionLabel)
                            .font(.caption2.weight(.semibold))
                    }

                    if let activity = lastActivityDate {
                        Text(activity, style: .relative)
                            .font(.caption)
                    }

                    Spacer(minLength: RemiTheme.Spacing.xs)

                    if session.openQuestionCount > 0 {
                        RemiQuestionCountBadge(count: session.openQuestionCount)
                    }
                }
                .foregroundStyle(.secondary)

                // Its own line: a short label shows whole, a long one is cut at its end.
                RemiSessionProfileLine(profile: session.profileBadge?.rowText, usage: session.usage)
                    .font(.caption2.weight(.semibold))

                if let resumeError = session.resumeError {
                    Text(resumeError)
                        .font(.caption)
                        .foregroundStyle(RemiTheme.Color.failure)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.vertical, RemiTheme.Spacing.xxs)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityLabel)
    }

    private var storedSessionLabel: String {
        if session.isResuming { return "Resuming…" }
        guard let identity = session.resumeIdentity else { return "Stored" }
        return "Stored · \(identity)"
    }

    // Built once; a row would otherwise build both on every render.
    private static let activityWithFraction = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let activityPlain = Date.ISO8601FormatStyle()

    private var lastActivityDate: Date? {
        guard let lastActivity = session.lastActivity else { return nil }
        return (try? Self.activityWithFraction.parse(lastActivity))
            ?? (try? Self.activityPlain.parse(lastActivity))
    }

    private var accessibilityLabel: String {
        var parts = [session.name, RemiHarnessDisplay.name(session.harness), statusLabel]
        if let badge = session.profileBadge, badge.rowText != nil { parts.append(badge.accessibilityLabel) }
        if let usage = session.usage { parts.append(usage.accessibilityLabel) }
        if let lastMessage = session.lastMessage, !lastMessage.isEmpty {
            parts.append(lastMessage)
        }
        if session.openQuestionCount > 0 {
            parts.append(
                session.openQuestionCount == 1
                    ? "1 question needs attention"
                    : "\(session.openQuestionCount) questions need attention"
            )
        }
        return parts.joined(separator: ", ")
    }

    private var statusLabel: String {
        switch session.status {
        case .needsYou: "Needs you"
        case .working: "Working"
        case .idle: "Idle"
        case .connecting: "Connecting"
        case .offline: "Finished"
        }
    }
}

private struct MacNoSessionsState: View {
    let onNewSession: () -> Void

    var body: some View {
        ContentUnavailableView {
            Label("No sessions", systemImage: "bubble.left.and.bubble.right")
        } description: {
            Text("Start an agent session on this machine. It will appear here and stay available as you switch machines.")
        } actions: {
            Button("New session", systemImage: "plus", action: onNewSession)
                .buttonStyle(.borderedProminent)
                .tint(RemiTheme.Color.accentFill)
        }
    }
}

private struct MacSelectSessionState: View {
    let canCreateSession: Bool
    let onNewSession: () -> Void

    var body: some View {
        ContentUnavailableView {
            Label("Choose a conversation", systemImage: "rectangle.split.3x1")
        } description: {
            Text("Select a session from the middle column, or start a new one on a connected machine.")
        } actions: {
            if canCreateSession {
                Button("New session", systemImage: "plus", action: onNewSession)
                    .buttonStyle(.glassProminent)
                    .tint(RemiTheme.Color.accentFill)
            }
        }
    }
}

private struct MacMachineConnectionState: View {
    let machine: MachineState
    let publicIdentity: PublicClientIdentity
    let onRetryApproval: () -> Void
    let onRetryConnection: () -> Void

    var body: some View {
        switch machine.status {
        case .connecting:
            ContentUnavailableView {
                Label("Connecting to \(machine.displayName)", systemImage: "arrow.trianglehead.2.clockwise.rotate.90")
            } description: {
                Text("Remi will load this machine’s active and resumable sessions when the connection is ready.")
            } actions: {
                ProgressView().controlSize(.small)
            }
        case .waitingForApproval(let fingerprint):
            MacAuthorizationState(
                title: "Authorization needed",
                detail: "Compare the client fingerprint, run the exact command on \(machine.displayName), then retry the connection.",
                machineName: machine.displayName,
                endpoint: machine.endpoint.displayAddress,
                fingerprint: fingerprint,
                authorizeCommand: publicIdentity.authorizeCommand(
                    label: Host.current().localizedName ?? "Mac"
                ),
                onRetry: onRetryApproval
            )
        case .waitingForRelayConfirmation(let fingerprint):
            MacAuthorizationState(
                title: "Confirm this Mac",
                detail: "Compare this machine fingerprint in the terminal on \(machine.displayName) and complete the pairing approval there.",
                machineName: machine.displayName,
                endpoint: machine.endpoint.displayAddress,
                fingerprint: fingerprint,
                authorizeCommand: nil,
                onRetry: nil
            )
        case .unavailable(let reason):
            if machine.endpoint.relayPin == nil {
                MacConnectionUnavailableState(
                    title: "Machine unavailable",
                    detail: reason ?? "Remi could not connect to \(machine.displayName).",
                    endpoint: machine.endpoint.displayAddress,
                    onRetry: machine.allowsConnectionRetry ? onRetryConnection : nil
                )
            } else {
                ContentUnavailableView(
                    "Relay machine unavailable",
                    systemImage: "network.slash",
                    description: Text(reason ?? "Pair again with a fresh relay token from \(machine.displayName).")
                )
            }
        case .disconnected:
            if machine.endpoint.relayPin == nil {
                MacConnectionUnavailableState(
                    title: "Machine offline",
                    detail: "Remi is not connected to \(machine.displayName).",
                    endpoint: machine.endpoint.displayAddress,
                    onRetry: machine.allowsConnectionRetry ? onRetryConnection : nil
                )
            } else {
                ContentUnavailableView(
                    "Relay machine offline",
                    systemImage: "network.slash",
                    description: Text("Remi will reconnect through the relay when the machine becomes available.")
                )
            }
        case .connected:
            ContentUnavailableView {
                Label("Loading sessions", systemImage: "clock")
            } description: {
                Text("Connected to \(machine.displayName). Waiting for its session list.")
            } actions: {
                ProgressView().controlSize(.small)
            }
        }
    }
}

private struct MacAuthorizationState: View {
    let title: LocalizedStringKey
    let detail: String
    let machineName: String
    let endpoint: String
    let fingerprint: String
    let authorizeCommand: String?
    let onRetry: (() -> Void)?
    @State private var copiedValue: CopiedAuthorizationValue?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.l) {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    Label(title, systemImage: "person.badge.clock")
                        .font(.title2.weight(.semibold))
                    Text(detail)
                        .foregroundStyle(.secondary)
                }

                VStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                    LabeledContent("Machine", value: machineName)
                    LabeledContent("Endpoint", value: endpoint)
                    Divider()
                    HStack(alignment: .center, spacing: RemiTheme.Spacing.s) {
                        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                            Group {
                                if authorizeCommand == nil {
                                    Text("Compare the fingerprint")
                                } else {
                                    Text("1. Compare the fingerprint")
                                }
                            }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Text(fingerprint)
                                .font(.system(.body, design: .monospaced).weight(.semibold))
                                .textSelection(.enabled)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        copyButton(
                            title: "Copy fingerprint",
                            copiedTitle: "Fingerprint copied",
                            systemImage: "number",
                            value: fingerprint,
                            copiedValue: .fingerprint
                        )
                    }

                    if let authorizeCommand {
                        Text("2. Run on the machine")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        HStack(alignment: .top, spacing: RemiTheme.Spacing.s) {
                            Text(authorizeCommand)
                                .font(.system(.callout, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)

                            copyButton(
                                title: "Copy authorization command",
                                copiedTitle: "Command copied",
                                systemImage: "doc.on.doc",
                                value: authorizeCommand,
                                copiedValue: .command
                            )
                        }
                        .padding(RemiTheme.Spacing.s)
                        .background(.background, in: .rect(cornerRadius: RemiTheme.Radius.control))
                    }
                }
                .padding(RemiTheme.Spacing.m)
                .background(.regularMaterial, in: .rect(cornerRadius: RemiTheme.Radius.card))

                if authorizeCommand != nil {
                    Label(
                        "Authorization lets this Mac view conversations, answer prompts, send chat, and manage sessions exposed by this Remi machine. The private key stays in this Mac’s Keychain.",
                        systemImage: "lock.shield"
                    )
                    .font(.callout)
                    .foregroundStyle(.secondary)
                } else {
                    Label(
                        "Relay confirmation happens only in the machine’s terminal. Create a new relay token if this pairing expires.",
                        systemImage: "network"
                    )
                    .font(.callout)
                    .foregroundStyle(.secondary)
                }

                if let onRetry {
                    Button("3. Retry connection", systemImage: "arrow.clockwise", action: onRetry)
                        .buttonStyle(.borderedProminent)
                        .tint(RemiTheme.Color.accentFill)
                        .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                }
            }
            .frame(maxWidth: 560, alignment: .leading)
            .padding(RemiTheme.Spacing.l)
            .frame(maxWidth: .infinity)
        }
    }

    private func copyButton(
        title: LocalizedStringKey,
        copiedTitle: LocalizedStringKey,
        systemImage: String,
        value: String,
        copiedValue: CopiedAuthorizationValue
    ) -> some View {
        Button {
            copy(value, value: copiedValue)
        } label: {
            Label(
                self.copiedValue == copiedValue ? copiedTitle : title,
                systemImage: self.copiedValue == copiedValue ? "checkmark" : systemImage
            )
            .labelStyle(.iconOnly)
            .frame(
                minWidth: RemiTheme.Size.minimumTapTarget,
                minHeight: RemiTheme.Size.minimumTapTarget
            )
        }
        .buttonStyle(.bordered)
        .help(self.copiedValue == copiedValue ? copiedTitle : title)
    }

    private func copy(_ text: String, value: CopiedAuthorizationValue) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copiedValue = value
    }
}

private enum CopiedAuthorizationValue: Equatable {
    case fingerprint
    case command
}

private struct MacConnectionUnavailableState: View {
    let title: LocalizedStringKey
    let detail: String
    let endpoint: String
    let onRetry: (() -> Void)?

    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: "desktopcomputer.trianglebadge.exclamationmark")
        } description: {
            VStack(spacing: RemiTheme.Spacing.xs) {
                Text(detail)
                Text(endpoint)
                    .font(RemiTheme.Typography.code)
                    .textSelection(.enabled)
            }
        } actions: {
            if let onRetry {
                Button("Retry connection", systemImage: "arrow.clockwise", action: onRetry)
                    .buttonStyle(.borderedProminent)
                    .tint(RemiTheme.Color.accentFill)
            }
        }
    }
}

struct MacAddMachineSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var draft = AddMachineDraft()
    let onAdd: (AddMachineRequest) -> UUID?
    let pairingOnly: Bool
    let pairingAttempts: [PairingAttemptState]
    let publicIdentity: PublicClientIdentity?
    let onCancelPairing: (UUID) -> Void
    /// The refusal for a secure address that is already saved, checked before submitting so the
    /// sheet stays open and shows it (#1641).
    let secureAddressConflict: (MachineEndpoint) -> String?
    @State private var attemptID: UUID?

    init(
        draft: AddMachineDraft = AddMachineDraft(),
        pairingOnly: Bool = false,
        pairingAttempts: [PairingAttemptState] = [],
        publicIdentity: PublicClientIdentity? = nil,
        onCancelPairing: @escaping (UUID) -> Void = { _ in },
        secureAddressConflict: @escaping (MachineEndpoint) -> String? = { _ in nil },
        onAdd: @escaping (AddMachineRequest) -> UUID?
    ) {
        if pairingOnly { draft.mode = .pairingCode }
        _draft = State(initialValue: draft)
        self.pairingOnly = pairingOnly
        self.onAdd = onAdd
        self.pairingAttempts = pairingAttempts
        self.publicIdentity = publicIdentity
        self.onCancelPairing = onCancelPairing
        self.secureAddressConflict = secureAddressConflict
    }

    var body: some View {
        VStack(spacing: 0) {
            MacAddMachineHeader()
                .padding(.horizontal, RemiTheme.Spacing.l)
                .padding(.top, RemiTheme.Spacing.l)
                .padding(.bottom, RemiTheme.Spacing.m)

            Form {
                if !pairingOnly {
                    Section {
                        Picker("Connection method", selection: $draft.mode) {
                            Label("Direct", systemImage: "point.3.connected.trianglepath.dotted")
                                .tag(AddMachineDraft.ConnectionMode.direct)
                            Label("Pairing code", systemImage: "qrcode")
                                .tag(AddMachineDraft.ConnectionMode.pairingCode)
                            Label("Relay", systemImage: "network")
                                .tag(AddMachineDraft.ConnectionMode.relay)
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                    } header: {
                        Label("Connection", systemImage: "link")
                    }
                }

                Section {
                    if draft.mode == .relay {
                        SecureField("Relay pairing token", text: $draft.relayToken)
                            .onSubmit(addMachine)
                        Text("Run remi pair --relay on the machine and paste its token. Compare the fingerprint in the terminal before approving. The machine is saved after confirmation.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        if let issue = draft.submissionIssue ?? draft.validationIssue {
                            Label(validationMessage(issue), systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(RemiTheme.Color.failure)
                        }
                    } else if draft.mode == .pairingCode {
                        TextField("remi://pair#…", text: $draft.pairingCode)
                            .onSubmit(addMachine)
                        if let payload = try? PairingPayload(scannedValue: draft.pairingCode.trimmingCharacters(in: .whitespacesAndNewlines)) {
                            LabeledContent("Machine fingerprint", value: payload.daemonFingerprint)
                                .fontDesign(.monospaced)
                            LabeledContent("This Mac", value: publicIdentity?.fingerprint ?? "Unavailable")
                                .fontDesign(.monospaced)
                            Text("Compare both fingerprints in the machine's terminal before approving this Mac.")
                                .font(.footnote)
                        }
                        if let issue = draft.submissionIssue ?? draft.validationIssue {
                            Label(validationMessage(issue), systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(RemiTheme.Color.failure)
                        }
                    } else {
                        TextField(
                            draft.secureTransport ? "Certificate hostname or IP address" : "Host or IP address",
                            text: $draft.host
                        )
                        TextField("Port", value: $draft.port, format: .number.grouping(.never))
                            .onSubmit(addMachine)
                        Toggle(isOn: $draft.secureTransport) {
                            Label(
                                "Secure connection (WSS)",
                                systemImage: draft.secureTransport ? "lock.fill" : "lock.open"
                            )
                        }
                        .accessibilityHint("Saves a separate secure machine entry that uses only wss:// with normal certificate checks")
                        if draft.secureTransport {
                            Text("For a machine with Remi's TLS listener. Enter the exact name on its certificate, such as its Tailscale MagicDNS name. The certificate must be trusted by this Mac; Remi does not pin it and never falls back to an unencrypted route. This is saved as a separate machine entry.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        if draft.secureHostRejected {
                            Label("Enter an IP address or DNS name that matches the machine's certificate.", systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(RemiTheme.Color.failure)
                        } else if draft.secureLoopbackRejected {
                            Label(AddMachineDraft.secureLoopbackMessage, systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(RemiTheme.Color.failure)
                        } else if let refusal = draft.secureRefusal {
                            Label(refusal, systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(RemiTheme.Color.failure)
                        } else if let issue = draft.submissionIssue ?? draft.validationIssue {
                            Label(validationMessage(issue), systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(RemiTheme.Color.failure)
                        }
                    }
                } header: {
                    if draft.mode == .relay {
                        Label("Pairing", systemImage: "qrcode")
                    } else {
                        Label("Address", systemImage: "server.rack")
                    }
                }

                Section {
                    if let attemptID, let attempt = pairingAttempts.first(where: { $0.id == attemptID }) {
                        Text(attempt.message)
                        if !attempt.phase.isTerminal { Button("Cancel pairing") { onCancelPairing(attemptID) } }
                    }
                    LabeledContent("Connection", value: draft.connectionSummary)
                    MacMachineAccessNotice(
                        relayMode: draft.mode == .relay,
                        secureDirect: draft.mode == .direct && draft.secureTransport
                    )
                } header: {
                    Label("System access", systemImage: "lock.shield")
                }
            }
            // The same grouped form as the New session sheet: labels on the left, controls on the
            // right, and the form fills the space between the header and the buttons. The
            // default two-column form centered a short form in a tall sheet and ran its fields
            // and notice text past the edges at the minimum width.
            .formStyle(.grouped)

            Divider()

            ViewThatFits(in: .horizontal) {
                HStack {
                    Spacer()
                    actionButtons
                }
                VStack(alignment: .trailing, spacing: RemiTheme.Spacing.s) {
                    actionButtons
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
            .padding(RemiTheme.Spacing.m)
        }
        .onDisappear { if let attemptID { onCancelPairing(attemptID) } }
        .frame(
            minWidth: 520,
            idealWidth: dynamicTypeSize.isAccessibilitySize ? 680 : 580,
            maxWidth: 720,
            minHeight: dynamicTypeSize.isAccessibilitySize ? 620 : 540,
            idealHeight: dynamicTypeSize.isAccessibilitySize ? 700 : 600,
            maxHeight: 760
        )
    }

    @ViewBuilder private var actionButtons: some View {
        Button("Cancel", role: .cancel) { dismiss() }
        Button("Add", action: addMachine)
        .buttonStyle(.glassProminent)
        .tint(RemiTheme.Color.accentFill)
        .disabled(!draft.canSubmit)
        .keyboardShortcut(.defaultAction)
        .accessibilityHint("Adds the machine using the connection summary")
    }

    private func addMachine() {
        guard let request = draft.makeRequest(proposedLabel: Host.current().localizedName ?? "Mac", fallbackLabel: "Mac") else { return }
        if case .endpoint(let endpoint) = request, endpoint.secure, let refusal = secureAddressConflict(endpoint) {
            draft.refuseSecureEndpoint(refusal)
            return
        }
        attemptID = onAdd(request)
        if attemptID == nil { dismiss() }
    }

    private func validationMessage(_ issue: AddMachineDraft.ValidationIssue) -> LocalizedStringResource {
        switch issue {
        case .pairingCodeRequiresForm: "Select Pairing code to paste a complete remi:// link."
        case .missingPairingCode: "Paste the pairing code from remi pair."
        case .invalidPairingCode(let error): "Pairing code not accepted (\(error.rawValue)). Run remi pair again."
        case .missingHost: "Enter a host or IP address."
        case .invalidPort: "Enter a port from 1 through 65535."
        case .missingRelayToken: "Paste the relay pairing token from the machine."
        case .invalidRelayToken: "The relay token is invalid or expired. Create a new token on the machine."
        }
    }
}

private struct MacAddMachineHeader: View {
    var body: some View {
        HStack(spacing: RemiTheme.Spacing.m) {
            Image(systemName: "desktopcomputer.and.macbook")
                .font(.title2.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(width: RemiTheme.Size.minimumTapTarget, height: RemiTheme.Size.minimumTapTarget)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                Text("Add machine")
                    .font(.title2.weight(.semibold))
                Text("Connect this Mac to a Remi hub you control.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            Spacer()
        }
    }
}

private struct MacMachineAccessNotice: View {
    let relayMode: Bool
    var secureDirect = false

    var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
            if !relayMode && !secureDirect {
                Label {
                    Text("Direct connections are not encrypted by Remi. Use loopback, an SSH tunnel, or a trusted VPN, or enable Secure connection (WSS) for a TLS host.")
                        .foregroundStyle(.secondary)
                } icon: {
                    Image(systemName: "exclamationmark.shield")
                        .foregroundStyle(RemiTheme.Color.caution)
                }
                .font(.footnote.weight(.medium))
            } else if secureDirect {
                Label {
                    Text("Uses wss:// with normal macOS certificate checks and never falls back to plain ws://.")
                        .foregroundStyle(.secondary)
                } icon: {
                    Image(systemName: "lock.shield")
                        .foregroundStyle(.secondary)
                }
                .font(.footnote.weight(.medium))
            }

            DisclosureGroup {
                Text("After approval, this Mac can view sessions and transcripts, answer prompts, send chat, and start, resume, or stop sessions exposed by this machine.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .padding(.top, RemiTheme.Spacing.xs)
            } label: {
                Label("View, answer, and manage exposed sessions", systemImage: "checkmark.shield")
                    .font(.subheadline.weight(.semibold))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, RemiTheme.Spacing.xxs)
    }
}

private struct MacLiveNewSessionSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let machines: [MachineState]
    let recentRepositories: [String: [RecentRepository]]
    let onCreate: (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void

    @State private var draft: NewSessionDraft
    @FocusState private var repositoryFocused: Bool

    init(
        machines: [MachineState],
        recentRepositories: [String: [RecentRepository]],
        preferredMachineID: String? = nil,
        preferredRepository: String? = nil,
        store: MachineStore? = nil,
        onCreate: @escaping (MachineEndpoint, String, String, [String], WorkspaceRequest?) -> Void
    ) {
        self.machines = machines
        self.recentRepositories = recentRepositories
        self.onCreate = onCreate
        let initialDraft = NewSessionDraft(
            machines: machines,
            recentRepositoriesByMachine: recentRepositories,
            preferredMachineID: preferredMachineID,
            preferredRepository: preferredRepository,
            store: store
        )
        _draft = State(initialValue: initialDraft)
    }

    var body: some View {
        VStack(spacing: 0) {
            MacNewSessionHeader()
                .padding(.horizontal, RemiTheme.Spacing.l)
                .padding(.top, RemiTheme.Spacing.l)
                .padding(.bottom, RemiTheme.Spacing.m)

            Form {
                Section {
                    if machines.count == 1 {
                        LabeledContent(
                            "Machine",
                            value: draft.selectedMachine?.displayName ?? "Unavailable"
                        )
                    } else {
                        Picker("Machine", selection: $draft.machineID) {
                            ForEach(machines) { machine in
                                Text(machine.displayName).tag(machine.id)
                            }
                        }
                    }

                    if !draft.recentRepositories.isEmpty {
                        Picker("Recent repository", selection: recentRepositorySelection) {
                            Text("Choose a repository").tag("")
                            ForEach(draft.recentRepositories) { item in
                                Text("\(item.name) — \(item.repository)").tag(item.repository)
                            }
                        }
                    }

                    TextField(draft.workspaceCapable ? "Repository" : "Existing directory", text: $draft.repository)
                        .focused($repositoryFocused)
                        .onSubmit { draft.commitDestination() }
                } header: {
                    Label("Location", systemImage: "desktopcomputer")
                }

                Section {
                    if draft.workspaceCapable {
                        Toggle("Create a new branch and worktree", isOn: $draft.createsWorktree)
                        if draft.createsWorktree {
                            TextField("Branch", text: $draft.branch)
                            TextField("Base branch (optional)", text: $draft.base)
                        }
                    } else {
                        Label("Existing directory", systemImage: "folder")
                            .foregroundStyle(.secondary)
                    }
                } header: {
                    Label("Workspace", systemImage: "arrow.triangle.branch")
                } footer: {
                    Text(helperText)
                }

                Section {
                    Picker("Harness", selection: $draft.harness) {
                        ForEach(draft.availableHarnesses, id: \.self) { value in
                            Text(NewSessionDraft.harnessName(value)).tag(value)
                        }
                    }
                    if draft.usesProfiles {
                        RemiNewSessionProfileRows(draft: draft)
                    }
                    TextField("Model (optional)", text: $draft.model)
                } header: {
                    Label("Agent", systemImage: "sparkles")
                }
            }
            .formStyle(.grouped)
            .disabled(draft.isCreatingInProfile)
            .onChange(of: repositoryFocused) { _, focused in
                if !focused { draft.commitDestination() }
            }
            .onChange(of: draft.profileSupport.route) { _, _ in draft.profileRouteChanged() }
            .onChange(of: draft.profileCreated) { _, created in
                if created { dismiss() }
            }
            .onDisappear { draft.closeProfileFlow() }
            .onChange(of: draft.profileCreateResultRevision) { _, _ in RemiProfileCreateResult.announce(draft) }

            Divider()

            // Beside Create, so a refusal is in view where the person acted.
            if draft.profileCreateMessage != nil {
                RemiProfileCreateResult(draft: draft)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, RemiTheme.Spacing.m)
                    .padding(.top, RemiTheme.Spacing.s)
            }

            // Cancel and Create stay side by side; the summary gives way (it truncates) before
            // they do. At accessibility sizes the summary takes its own line above them.
            Group {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: RemiTheme.Spacing.s) {
                        launchSummary
                        actionButtons
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                } else {
                    HStack(spacing: RemiTheme.Spacing.m) {
                        launchSummary
                            .frame(maxWidth: .infinity, alignment: .leading)
                        actionButtons
                    }
                }
            }
            .padding(RemiTheme.Spacing.m)
        }
        .frame(
            minWidth: 520,
            idealWidth: dynamicTypeSize.isAccessibilitySize ? 720 : 620,
            maxWidth: 760,
            minHeight: dynamicTypeSize.isAccessibilitySize ? 620 : 500,
            idealHeight: dynamicTypeSize.isAccessibilitySize ? 700 : 560,
            maxHeight: 760
        )
    }

    private var launchSummary: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            Image(systemName: draft.canCreate ? "checkmark.circle.fill" : "circle.dashed")
                .foregroundStyle(draft.canCreate ? RemiTheme.Color.accentText : Color.secondary)

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                if draft.canCreate {
                    Text("Ready to create")
                        .font(.subheadline.weight(.semibold))
                } else {
                    Text("Complete the required fields")
                        .font(.subheadline.weight(.semibold))
                }
                Text(verbatim: summaryText)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    .truncationMode(.middle)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var summaryText: String {
        var parts = [
            draft.selectedMachine?.displayName ?? String(localized: "Unavailable"),
            draft.destinationSummary,
            NewSessionDraft.harnessName(draft.harness),
        ]
        if draft.usesProfiles {
            parts.append(draft.selectedProfile.map { "Profile " + RemiSessionProfileBadge.oneLine($0.label) }
                ?? "Profile not chosen")
        }
        return parts.joined(separator: " · ")
    }

    /// A recent repository is a committed destination: it is looked up at once.
    private var recentRepositorySelection: Binding<String> {
        Binding(get: { draft.repository }, set: {
            draft.repository = $0
            draft.commitDestination()
        })
    }

    private var actionButtons: some View {
        HStack(spacing: RemiTheme.Spacing.s) {
            Button("Cancel", role: .cancel) { dismiss() }
            createButton
        }
        .fixedSize()
    }

    private var createButton: some View {
        Button(draft.isCreatingInProfile ? "Creating…" : "Create") {
            // A capable machine's sheet stays open until the matching result; a refusal keeps the draft.
            if draft.usesProfiles {
                draft.createInProfile()
                return
            }
            guard let submission = draft.submission else { return }
            onCreate(
                submission.endpoint,
                submission.directory,
                submission.harness,
                submission.arguments,
                submission.workspace
            )
            dismiss()
        }
        .buttonStyle(.glassProminent)
        .tint(RemiTheme.Color.accentFill)
        .disabled(!draft.canCreate)
        .keyboardShortcut(.defaultAction)
        .accessibilityHint("Starts the session using the launch summary")
    }

    private var helperText: LocalizedStringResource {
        if !draft.workspaceCapable {
            return "This machine does not support workspaces yet. Remi will start in the existing directory."
        }
        return draft.createsWorktree
            ? "The machine creates a worktree next to the repository. Remi does not delete it when the session ends."
            : "The session starts in the repository’s main worktree."
    }

}

private struct MacNewSessionHeader: View {
    var body: some View {
        HStack(spacing: RemiTheme.Spacing.m) {
            Image(systemName: "plus.bubble")
                .font(.title2.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(width: RemiTheme.Size.minimumTapTarget, height: RemiTheme.Size.minimumTapTarget)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: RemiTheme.Radius.control))

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                Text("New session")
                    .font(.title2.weight(.semibold))
                Text("Choose where the agent works and how it starts.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            Spacer()
        }
    }
}

#if DEBUG
private var workspacePreviewMachine: MachineState {
    var machine = MachineState(
        endpoint: MachineEndpoint(host: "studio.local", port: 18765),
        displayName: "Studio"
    )
    machine.status = .connected
    machine.capabilities = ["workspaces"]
    machine.harnesses = ["claude", "codex"]
    return machine
}

#Preview("Workspace session") {
    MacLiveNewSessionSheet(
        machines: [workspacePreviewMachine],
        recentRepositories: [
            workspacePreviewMachine.id: [
                RecentRepository(
                    repository: "~/Documents/git/remi",
                    name: "remi",
                    lastUsedAt: "2026-10-07T12:00:00Z"
                ),
            ],
        ],
        onCreate: { _, _, _, _, _ in }
    )
}

#Preview("Workspace session · Accessibility") {
    MacLiveNewSessionSheet(
        machines: [workspacePreviewMachine],
        recentRepositories: [
            workspacePreviewMachine.id: [
                RecentRepository(
                    repository: "~/Documents/git/remi",
                    name: "remi",
                    lastUsedAt: "2026-10-07T12:00:00Z"
                ),
            ],
        ],
        onCreate: { _, _, _, _, _ in }
    )
    .environment(\.dynamicTypeSize, .accessibility5)
}

#Preview("Add machine · Accessibility") {
    MacAddMachineSheet(onAdd: { _ in nil })
        .environment(\.dynamicTypeSize, .accessibility5)
}

#Preview("Add machine · Dark") {
    MacAddMachineSheet(onAdd: { _ in nil })
        .preferredColorScheme(.dark)
}

#Preview("Add machine · Relay error") {
    MacAddMachineSheet(draft: rejectedRelayMachineDraft, onAdd: { _ in nil })
}

#Preview("Session triage · Dark") {
    MacSessionList(
        machineID: "studio",
        sessions: workspacePreviewSessions,
        selection: .constant("waiting"),
        onResume: { _ in },
        onNewSessionHere: { _ in },
        onTerminate: { _ in }
    )
    .frame(width: 460, height: 640)
    .preferredColorScheme(.dark)
}

#Preview("Session triage · Accessibility") {
    MacSessionList(
        machineID: "studio",
        sessions: workspacePreviewSessions,
        selection: .constant("waiting"),
        onResume: { _ in },
        onNewSessionHere: { _ in },
        onTerminate: { _ in }
    )
    .frame(width: 620, height: 720)
    .environment(\.dynamicTypeSize, .accessibility5)
}

private var workspacePreviewSessions: [RemiSessionSummary] {
    [
        RemiSessionSummary(
            id: "waiting",
            machineID: "studio",
            machineName: "Studio",
            name: "Native workspace",
            harness: "claude",
            project: "remi",
            projectPath: "~/Documents/git/remi",
            status: .needsYou,
            lastMessage: "Review the workspace navigation changes",
            openQuestionCount: 1,
            canTerminate: true
        ),
        RemiSessionSummary(
            id: "stored",
            machineID: "studio",
            machineName: "Studio",
            name: "Notification follow-up",
            harness: "codex",
            project: "remi",
            projectPath: "~/Documents/git/remi",
            status: .offline,
            lastMessage: "Finished and ready to revisit",
            isLive: false,
            canResume: true
        ),
    ]
}

@MainActor private var rejectedRelayMachineDraft: AddMachineDraft {
    struct Rejected: Error {}
    let draft = AddMachineDraft { _ in throw Rejected() }
    draft.mode = .relay
    draft.relayToken = "expired-token"
    _ = draft.makeEndpoint()
    return draft
}
#endif

private struct OpenedUsage: Identifiable {
    let machineID: String
    /// Nil shows every profile of the machine.
    let profileID: String?
    var id: String { "\(machineID)|\(profileID ?? "")" }
}

/// The state a grace-period task is keyed on, so it restarts when a machine connects,
/// disconnects, or a grace period ends.
private struct GraceWindow: Hashable {
    let connectedAt: [String: Date]
    let tick: Int
}
