import RemiKit
import RemiUI
import SwiftUI
import UIKit

typealias PhoneTranscriptInput = RemiTranscriptInput

struct SessionScreen: View {
    let session: RemiSessionSummary
    let chatMediaStore: MachineStore?
    let transcript: [RemiTranscriptEntry]
    let questions: [RemiQuestionCardModel]
    let views: [SessionViewMeta]
    let viewsLoaded: Bool
    /// Whether the transcript of a conversation (the session id or a subagent id) is still arriving.
    let isLoadingTranscript: (String) -> Bool
    let transcriptForView: (String) -> [RemiTranscriptEntry]
    let transcriptInput: PhoneTranscriptInput?
    let transcriptInputForView: (String) -> PhoneTranscriptInput?
    let onSelectView: (String) -> Void
    let onAnswer: (String, String) -> Void
    let onSubmit: (String, [RemiQuestionStepSelection]) -> Void
    let onCancel: (String) -> Void
    let onSend: (SessionSendIntent) async -> Bool
    let onDismissOutgoing: (String) -> Void
    let onTerminate: () -> Void
    let onClose: () -> Void
    let focusQuestionRequest: String?
    /// Puts a refused message that its row keeps back into the empty message box, by its entry id.
    let onPutBackOutgoing: (String) -> Void
    private let sessionDraft: SessionDraft?
    /// Reports the pushed conversation and reading position, so the shell can hand
    /// them back if it rebuilds this screen (a switch between compact and regular width).
    let onViewStateChange: (RemiSessionViewState) -> Void
    /// The terminal, and the file download that a machine offers (#1639).
    let panes: SessionPanes
    /// Direct Claude image attachment state and actions for this session (#1313).
    let imageAttachment: SessionImageAttachment?
    /// Reconnects structured chat for this session.
    let onComposerReconnect: (() -> Void)?
    /// Inline clear-the-computer-draft actions (#2008).
    let clearComputerDraft: RemiComposerClearActions
    /// Take over or hand back this delegated worker (M2); nil shows the badge without a control.
    let onSubagentControl: ((SubagentControlAction) -> Void)?
    let profileUsage: RemiSessionProfileUsage?
    let modelActions: RemiComposerModelActions?

    /// What the person chose; `shown` is what the present width can show of it.
    @State private var chosenView: RemiSessionView
    @State private var width = RemiSessionViewWidth(0)
    @State private var answerRequest = 0
    @State private var isShowingFiles = false
    @State private var presentingPhotoPicker = false
    @State private var presentingFilePicker = false
    @State private var localImagePickerError: String?
    /// Only where no session store gives one, as in a preview.
    @State private var ownDraft = SessionDraft()
    @State private var selectedViewID: String
    @State private var composerDismissRequest = 0
    @State private var focusState: PhoneQuestionFocusState
    @State private var confirmingTermination = false
    @State private var isSearchPresented = false
    @State private var searchFocusRequest = 0
    @State private var reviewState = RemiTranscriptReviewState()
    @State private var reviewMemory = RemiConversationReviewMemory()
    @State private var visibleEntryID: String?
    @State private var lastVisibleEntryID: String?
    @State private var expandedEntryIDs: Set<String> = []
    @State private var presentation = RemiTranscriptPresentation()
    @State private var pendingRestoreEntryID: String?
    @State private var conversationGeneration = 0
    @State private var followsLatest: Bool
    @State private var expandedMessageIDs: Set<String> = []
    @State private var atLatest = true
    @State private var latestScrollRequest = 0
    @State private var reviewSessionID: String
    @AccessibilityFocusState private var accessibilityQuestionID: String?

    init(
        session: RemiSessionSummary,
        chatMediaStore: MachineStore? = nil,
        transcript: [RemiTranscriptEntry] = [],
        transcriptInput: PhoneTranscriptInput? = nil,
        questions: [RemiQuestionCardModel],
        views: [SessionViewMeta] = [],
        viewsLoaded: Bool = true,
        isLoadingTranscript: @escaping (String) -> Bool = { _ in false },
        initialConversationID: String? = nil,
        initialQuestionID: String? = nil,
        transcriptForView: @escaping (String) -> [RemiTranscriptEntry] = { _ in [] },
        transcriptInputForView: @escaping (String) -> PhoneTranscriptInput? = { _ in nil },
        onSelectView: @escaping (String) -> Void = { _ in },
        onAnswer: @escaping (String, String) -> Void = { _, _ in },
        onSubmit: @escaping (String, [RemiQuestionStepSelection]) -> Void = { _, _ in },
        onCancel: @escaping (String) -> Void = { _ in },
        onSend: @escaping (SessionSendIntent) async -> Bool = { _ in true },
        onDismissOutgoing: @escaping (String) -> Void = { _ in },
        onTerminate: @escaping () -> Void = {},
        onClose: @escaping () -> Void = {},
        focusQuestionRequest: String? = nil,
        draft: SessionDraft? = nil,
        onPutBackOutgoing: @escaping (String) -> Void = { _ in },
        restoredState: RemiSessionViewState = RemiSessionViewState(),
        onViewStateChange: @escaping (RemiSessionViewState) -> Void = { _ in },
        panes: SessionPanes = SessionPanes(),
        initialView: RemiSessionView = .chat,
        imageAttachment: SessionImageAttachment? = nil,
        onComposerReconnect: (() -> Void)? = nil,
        clearComputerDraft: RemiComposerClearActions = RemiComposerClearActions(),
        onSubagentControl: ((SubagentControlAction) -> Void)? = nil,
        profileUsage: RemiSessionProfileUsage? = nil,
        modelActions: RemiComposerModelActions? = nil
    ) {
        self.onComposerReconnect = onComposerReconnect
        self.clearComputerDraft = clearComputerDraft
        self.onSubagentControl = onSubagentControl
        self.profileUsage = profileUsage
        self.modelActions = modelActions
        self.panes = panes
        self.imageAttachment = imageAttachment
        _chosenView = State(initialValue: initialView)
        self.session = session
        self.chatMediaStore = chatMediaStore
        self.transcript = transcript
        self.transcriptInput = transcriptInput
        self.transcriptInputForView = transcriptInputForView
        self.questions = questions
        self.views = views
        self.viewsLoaded = viewsLoaded
        self.isLoadingTranscript = isLoadingTranscript
        // A conversation the route names (a notification) wins over the one left open.
        _selectedViewID = State(initialValue: initialConversationID ?? restoredState.selectedViewID)
        sessionDraft = draft
        self.onPutBackOutgoing = onPutBackOutgoing
        _pendingRestoreEntryID = State(initialValue: restoredState.visibleEntryID)
        _followsLatest = State(initialValue: restoredState.followsLatest)
        _focusState = State(initialValue: PhoneQuestionFocusState(
            initial: initialQuestionID,
            loaded: questions.map(\.questionID)
        ))
        _reviewSessionID = State(initialValue: session.id)
        self.transcriptForView = transcriptForView
        self.onSelectView = onSelectView
        self.onAnswer = onAnswer
        self.onSubmit = onSubmit
        self.onCancel = onCancel
        self.onSend = onSend
        self.onDismissOutgoing = onDismissOutgoing
        self.onTerminate = onTerminate
        self.onClose = onClose
        self.focusQuestionRequest = focusQuestionRequest
        self.onViewStateChange = onViewStateChange
    }

    /// A delegated worker's badge and Take over control, and a parent's worker update (M2).
    @ViewBuilder private var subagentHeader: some View {
        if let subagent = session.subagent {
            RemiSubagentBar(subagent, onControl: onSubagentControl)
        }
        if let attention = session.subagentAttention {
            RemiSubagentAttentionLabel(attention)
        }
    }

    private var draft: SessionDraft { sessionDraft ?? ownDraft }

    private var viewState: RemiSessionViewState {
        RemiSessionViewState(
            selectedViewID: selectedViewID,
            visibleEntryID: pendingRestoreEntryID ?? visibleEntryID,
            followsLatest: followsLatest
        )
    }

    private var shown: RemiSessionView { width.shown(chosenView, isLive: session.isLive) }

    private var terminalPane: some View {
        RemiTerminalPaneView(terminal: panes.terminal, onOpenChat: { chosenView = .chat })
            .id(session.id)
    }

    /// The question that waits while the conversation is not on screen.
    private var waitingQuestion: String? {
        shown == .terminal ? questions.first?.text : nil
    }

    private func answerWaitingQuestion() {
        guard let question = questions.first else { return }
        chosenView = .chat
        focusState.request(question.questionID, loaded: questions.map(\.questionID))
        answerRequest += 1
    }

    private var conversation: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                VStack(spacing: 0) {
                    if isSearchPresented {
                        RemiTranscriptSearchBar(
                            query: searchQueryBinding,
                            resultPosition: reviewState.resultPosition,
                            resultCount: reviewState.matchingEntryIDs.count,
                            onPrevious: {
                                pendingRestoreEntryID = nil
                                reviewState.selectPrevious()
                            },
                            onNext: {
                                pendingRestoreEntryID = nil
                                reviewState.selectNext()
                            },
                            onClose: closeSearch
                        )
                        .id(searchFocusRequest)
                    }

                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                            SessionIdentityHeader(
                                machineName: session.machineName,
                                project: session.project,
                                harness: session.harness,
                                status: session.status,
                                profile: session.profileBadge,
                                controls: session.controls,
                                contextUsage: chatMediaStore?.contextUsage(machineID: session.machineID, sessionID: session.id),
                                profileUsage: profileUsage,
                                usage: session.usage
                            )

                            if let notice = sessionActionState?.notice {
                                Text(verbatim: notice).accessibilityAddTraits(.updatesFrequently)
                            }
                            subagentHeader

                            if !views.isEmpty {
                                ConversationPicker(
                                    views: views,
                                    selectedViewID: $selectedViewID
                                )
                            }

                            switch conversationPlaceholder {
                            case .loading:
                                PhoneConversationLoadingState()
                            case .empty:
                                PhoneConversationEmptyState(
                                    isSubagent: !selectedViewID.isEmpty,
                                    isFinished: !session.isLive
                                )
                            case .loadingMore:
                                ProgressView("Loading earlier messages")
                                    .controlSize(.small)
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .frame(maxWidth: .infinity)
                            case .none:
                                EmptyView()
                            }

                            ForEach(focusedQuestions) { question in
                                questionCard(question)
                            }

                            let matchingEntryIDs = Set(reviewState.matchingEntryIDs)
                            RemiTranscriptRowsView(
                                displayRows: presentation.displayRows(expanded: expandedEntryIDs),
                                expandedEntryIDs: $expandedEntryIDs
                            ) { entry in
                                RemiTranscriptEntryView(
                                    entry: entry,
                                    onDismissOutgoing: onDismissOutgoing,
                                    onPutBackOutgoing: onPutBackOutgoing,
                                    isSearchMatch: matchingEntryIDs.contains(entry.id),
                                    isSelectedSearchMatch: reviewState.selectedEntryID == entry.id,
                                    messageExpansion: RemiScrollPositionPolicy.messageExpansion(for: entry.id,
                                        expandedIDs: $expandedMessageIDs, followsLatest: $followsLatest, visibleEntryID: $visibleEntryID,
                                        pendingRestoreEntryID: $pendingRestoreEntryID,
                                        onCollapse: { collapse in
                                            let generation = conversationGeneration
                                            proxy.scrollTo(entry.id, anchor: .top)
                                            Task { @MainActor in
                                                // Let the scroll render while the expanded row still has its full height.
                                                try await Task.sleep(for: .milliseconds(34))
                                                guard generation == conversationGeneration else { return }
                                                collapse()
                                            }
                                        })
                                )
                                .contextMenu {
                                    Button("Copy", systemImage: "doc.on.doc") {
                                        UIPasteboard.general.string = entry.copyText
                                    }
                                }
                            }

                            ForEach(remainingQuestions) { question in
                                questionCard(question)
                            }
                            Color.clear.frame(height: 1)
                                .padding(.bottom, RemiTheme.Spacing.m)
                                .id(RemiTranscriptScrollTarget.latest)
                        }
                        .padding([.horizontal, .top], RemiTheme.Spacing.m)
                        .scrollTargetLayout()
                        .remiReadableScrollColumn()
                    }
                    .frame(maxWidth: .infinity)
                    .modifier(RemiTranscriptScrollBehavior(followsLatest: followBinding, atLatest: $atLatest,
                        isReviewing: isSearchPresented || focusedQuestionID != nil,
                        onFollow: { scrollToLatest(using: proxy) }))
                    // Do not let the saved top row compete with a jump to the tail (#1824).
                    .scrollPosition(id: RemiScrollPositionPolicy.effectiveBinding(
                        followsLatest: followsLatest, following: trackingPositionBinding, review: $visibleEntryID), anchor: .top)
                    .onScrollTargetVisibilityChange(idType: String.self, threshold: 0.001) { ids in
                        let visible = Set(ids)
                        if let row = orderedScrollTargetIDs.first(where: { visible.contains($0) }) {
                            lastVisibleEntryID = row
                        }
                    }
                    .onChange(of: visibleEntryID) { _, row in
                        if let row { lastVisibleEntryID = row }
                    }
                    .onChange(of: followsLatest, initial: true) { _, following in
                        if following {
                            visibleEntryID = RemiScrollPositionPolicy.positionAfterFollowChange(
                                followsLatest: true, visibleEntryID: visibleEntryID, lastVisibleEntryID: lastVisibleEntryID)
                        }
                    }
                    // A tap on the transcript puts the composer's keyboard away; the draft stays.
                    // It asks the composer to let go, so a tap that lands on another text field
                    // (a question's free-text answer) does not fight that field for focus.
                    .simultaneousGesture(TapGesture().onEnded { composerDismissRequest += 1 })
                    .modifier(SessionNavigationBarBehavior())
                    .onAppear {
                        focusQuestion(using: proxy)
                        scrollToLatest(using: proxy)
                    }
                    .onChange(of: questions.map(\.questionID)) { _, questionIDs in
                        focusState.questionsChanged(questionIDs)
                        if focusedQuestionID != nil {
                            focusQuestion(using: proxy)
                        } else {
                            accessibilityQuestionID = nil
                        }
                    }
                    .onChange(of: focusQuestionRequest) { _, request in
                        guard let request else { return }
                        focusState.request(request, loaded: questions.map(\.questionID))
                        // Clear now and announce in a later transaction, so VoiceOver
                        // announces the same question again when it is re-notified.
                        accessibilityQuestionID = nil
                        Task { @MainActor in focusQuestion(using: proxy) }
                    }
                    .onChange(of: answerRequest) { _, _ in
                        accessibilityQuestionID = nil
                        Task { @MainActor in focusQuestion(using: proxy) }
                    }
                    .onChange(of: reviewState.selectedEntryID) { _, entryID in
                        scrollToSearchResult(entryID, using: proxy)
                    }
                    .onChange(of: latestScrollRequest) { _, _ in scheduleScrollToLatest(using: proxy) }
                }
            }

        }
    }

    var body: some View {
        RemiSessionPanes(shown: shown, width: width) {
            conversation
                .remiTerminalInPlace(shown == .terminal) { terminalPane }
                .remiWaitingQuestionLine(waitingQuestion, onAnswer: answerWaitingQuestion)
                .remiSessionInteractionBar(
                    draft: draft,
                    state: interactionState,
                    composer: session.composer,
                    clearComputerDraft: clearComputerDraft,
                    structuredChat: session.structuredChat,
                    onReconnect: onComposerReconnect,
                    atLatest: shown == .terminal || !RemiScrollPositionPolicy.canJumpToLatest(
                        hasActivity: latestActivityID != nil, atLatest: atLatest, followsLatest: followsLatest),
                    onJumpToLatest: jumpToLatestActivity,
                    imageAttachment: imageAttachmentActions,
                    controls: session.controls,
                    modelActions: modelActions,
                    profileUsage: profileUsage,
                    onSend: onSend,
                    onInterrupt: nil
                )
                .environment(\.remiQuestionLineIsShown, waitingQuestion != nil)
        } terminal: {
            terminalPane
        }
        .remiChatMedia(store: chatMediaStore,
                       session: MachineSessionKey(machineID: session.machineID, sessionID: session.id),
                       showing: shown != .terminal && selectedViewID.isEmpty, allowsSideViewer: shown != .both)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = RemiSessionViewWidth($0) }
        .remiSessionActionSheet(store: chatMediaStore, machineID: session.machineID,
                                sessionID: session.id, conversation: selectedViewID)
        .sheet(isPresented: $isShowingFiles) { FilesPane(panes: panes) }
        .phoneImageAttachmentPickers(
            attachment: imageAttachment,
            presentingPhotoPicker: $presentingPhotoPicker,
            presentingFilePicker: $presentingFilePicker,
            localErrorMessage: $localImagePickerError
        )
        .environment(\.remiComposerDismissRequest, composerDismissRequest)
        .navigationTitle(session.displayTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if #available(iOS 27.0, *) {
                viewSwitchItem
                    .visibilityPriority(.high)
                if width.usesWords, canSearch {
                    ToolbarItem(placement: .topBarTrailing) { searchButton }
                }
                if showsSessionActions {
                    ToolbarItem(placement: .topBarTrailing) { sessionActions }
                        .visibilityPriority(.low)
                }
            } else {
                viewSwitchItem
                if width.usesWords, canSearch {
                    ToolbarItem(placement: .topBarTrailing) { searchButton }
                }
                if showsSessionActions {
                    ToolbarItem(placement: .topBarTrailing) { sessionActions }
                }
            }
        }
        .confirmationDialog(
            // The full name: this confirms a destructive action, so it names the session exactly as the
            // hub does and does not shorten it by the machine prefix (#1647).
            "Exit \(session.name)?",
            isPresented: $confirmingTermination,
            titleVisibility: .visible
        ) {
            Button("Exit session", role: .destructive) {
                onTerminate()
                onClose()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The agent process and its Remi session will close. Its transcript remains available for later review.")
        }
        .onChange(of: selectedViewID) { oldValue, newValue in
            focusState.clear()
            accessibilityQuestionID = nil
            if reviewSessionID == session.id {
                preserveReview(for: conversationID(viewID: oldValue))
            } else {
                reviewSessionID = session.id
            }
            restoreReview(for: conversationID(viewID: newValue))
            onSelectView(conversationID(viewID: newValue))
            synchronizePresentation(selectedTranscriptInput)
        }
        .onChange(of: selectedTranscriptInput, initial: true) { previous, input in
            guard previous.conversationID == input.conversationID else { return }
            synchronizePresentation(input)
        }
        .onChange(of: selectedTranscriptIsLoading) { _, loading in
            if !loading, needsInitialRestore { synchronizePresentation(selectedTranscriptInput) }
        }
        .onChange(of: session.id) { _, _ in
            conversationGeneration += 1
            reviewMemory.reset()
            expandedMessageIDs.removeAll()
            resetReview()
            visibleEntryID = nil
            lastVisibleEntryID = nil
            followsLatest = true
            if selectedViewID.isEmpty {
                reviewSessionID = session.id
                synchronizePresentation(selectedTranscriptInput)
            } else {
                selectedViewID = ""
            }
        }
        .onChange(of: viewState) { _, state in onViewStateChange(state) }
        .onChange(of: viewsLoaded, initial: true) { _, loaded in
            guard loaded else { return }
            reconcileConversationSelection()
        }
        .onChange(of: views.map(\.agentId)) { _, _ in
            guard viewsLoaded else { return }
            reconcileConversationSelection()
        }
    }

    private func reconcileConversationSelection() {
        let resolved = RemiConversationSelection.reconciledViewID(
            selectedViewID: selectedViewID,
            views: views,
            viewsLoaded: viewsLoaded
        )
        if resolved != selectedViewID { selectedViewID = resolved }
    }

    /// What stands in for the entries: loading, empty, or nothing. Open questions count as content.
    private var conversationPlaceholder: RemiConversationPlaceholder {
        RemiConversationPlaceholder.resolve(
            isLoading: selectedTranscriptIsLoading,
            hasEntries: !visibleTranscript.isEmpty || !visibleQuestions.isEmpty
        )
    }

    private var viewSwitchItem: some ToolbarContent {
        // The segmented picker draws its own background. Give it a separate toolbar group.
        ToolbarItem(placement: .topBarTrailing) { viewSwitch }
            .sharedBackgroundVisibility(.hidden)
    }

    private var viewSwitch: some View {
        RemiSessionViewSwitch(
            offered: width.offered(isLive: session.isLive), usesWords: width.usesWords,
            selection: Binding(get: { shown }, set: { chosenView = $0 })
        )
    }

    /// Search has nothing to act on in an empty conversation. From Terminal it goes to Chat, so that the
    /// bar keeps its controls, and the switch its place, whatever is chosen.
    private var canSearch: Bool { !visibleTranscript.isEmpty }

    private var searchButton: some View {
        Button("Search conversation", systemImage: "magnifyingglass") {
            if shown == .terminal { chosenView = .chat }
            pendingRestoreEntryID = nil
            stopFollowing()
            isSearchPresented = true
            searchFocusRequest += 1
        }
    }

    private var sessionActionState: SessionActionPresentation? {
        guard selectedViewID.isEmpty else { return nil }
        return chatMediaStore?.sessionActions(machineID: session.machineID, sessionID: session.id)
    }

    private var sessionActions: some View {
        Menu("Session actions", systemImage: "ellipsis.circle") {
            RemiSessionActionMenu(actions: sessionActionState) { kind in
                chatMediaStore?.startSessionAction(kind, machineID: session.machineID, sessionID: session.id)
            }
            if !width.usesWords, canSearch { searchButton }
            if panes.filesBlock == nil {
                Button("Files", systemImage: "arrow.down.doc") { isShowingFiles = true }
            }
            if session.canTerminate {
                Button("Exit session", systemImage: "xmark.circle", role: .destructive) {
                    confirmingTermination = true
                }
            }
        }
    }

    private var showsSessionActions: Bool {
        sessionActionState?.compact == true || sessionActionState?.brief == true ||
            session.canTerminate || panes.filesBlock == nil || (!width.usesWords && canSearch)
    }

    private var latestActivityID: String? {
        RemiTranscriptNavigation.latestActivityID(lastEntryID: visibleTranscript.last?.id,
            lastQuestionID: visibleQuestions.last?.questionID)
    }

    private func jumpToLatestActivity() {
        focusState.clear()
        accessibilityQuestionID = nil
        resetReview()
        synchronizePins()
        followsLatest = true
        latestScrollRequest += 1
    }

    /// The id of the row showing `entryID`: the entry, or the collapsed tool group hiding it.
    private func displayRowID(_ entryID: String) -> String {
        RemiTranscriptGrouping.rowID(for: entryID, in: presentation.rows, expanded: expandedEntryIDs) ?? entryID
    }

    private var visibleTranscript: [RemiTranscriptEntry] { presentation.entries }

    private var selectedTranscriptIsLoading: Bool {
        isLoadingTranscript(conversationID(viewID: selectedViewID))
    }

    private var selectedTranscriptInput: PhoneTranscriptInput {
        let input = selectedViewID.isEmpty ? transcriptInput : transcriptInputForView(selectedViewID)
        if let input { return input }
        // Preview entries already have display models and can use the same grouping path.
        return PhoneTranscriptInput(conversationID: conversationID(viewID: selectedViewID), source: nil,
            pending: selectedViewID.isEmpty ? transcript : transcriptForView(selectedViewID))
    }

    private func synchronizePresentation(_ input: PhoneTranscriptInput) {
        let pins = Set(reviewState.matchingEntryIDs)
        presentation.synchronize(source: input.source, pending: input.pending, pinnedEntryIDs: pins)
        reviewState.refresh(entries: visibleTranscript)
        let refreshedPins = Set(reviewState.matchingEntryIDs)
        if refreshedPins != pins {
            presentation.synchronize(source: input.source, pending: input.pending, pinnedEntryIDs: refreshedPins)
        }
        finishInitialRestore()
        latestScrollRequest += 1
    }

    private func synchronizePins() {
        let input = selectedTranscriptInput
        presentation.synchronize(source: input.source, pending: input.pending,
            pinnedEntryIDs: Set(reviewState.matchingEntryIDs))
    }

    private var interactionState: RemiSessionInteractionState {
        .resolve(
            sessionIsLive: session.isLive,
            selectedViewID: selectedViewID,
            hasWaitingQuestions: !questions.isEmpty,
            acceptsTypedChat: session.hasComposer,
            harness: session.harness
        )
    }

    private var imageAttachmentActions: RemiImageAttachmentActions? {
        guard let attachment = imageAttachment else { return nil }
        return RemiImageAttachmentActions(
            state: attachment.state,
            unavailableReason: attachment.unavailableReason,
            canSendImageOnly: attachment.canSendImageOnly,
            onChoosePhoto: { presentingPhotoPicker = true },
            onChooseFile: { presentingFilePicker = true },
            onPasteImage: { handlePasteImage(attachment) },
            onCancel: { Task { await attachment.onCancel() } },
            onAddToDraft: { Task { await attachment.onAddToDraft() } },
            onClearStatus: { confirmed in Task { await attachment.onClearStatus(confirmed) } }
        )
    }

    private func handlePasteImage(_ attachment: SessionImageAttachment) {
        // Capture a live admission token from the store BEFORE reading UIPasteboard.
        let token: ImageAttachmentAdmissionToken
        switch attachment.onBeginSelection() {
        case .blocked(let reason):
            localImagePickerError = reason
            return
        case .admitted(let admitted):
            token = admitted
        }
        switch PhoneImageAttachmentPickerModifier.readPasteboardImage() {
        case .image(let data, let type):
            let task = Task { @MainActor in
                await attachment.onStageWithToken(token, data, type)
            }
            attachment.onRegisterProviderTask(token, task)
        case .unavailable(let message):
            attachment.onReleaseSelection(token)
            localImagePickerError = message
        }
    }

    private var searchQueryBinding: Binding<String> {
        Binding(
            get: { reviewState.query },
            set: { query in
                pendingRestoreEntryID = nil
                reviewState.update(query: query, entries: visibleTranscript)
                synchronizePins()
            }
        )
    }

    private var visibleQuestions: [RemiQuestionCardModel] {
        RemiConversationSelection.visibleQuestions(
            questions,
            selectedViewID: selectedViewID,
            focusedQuestionID: focusedQuestionID
        )
    }

    private var focusedQuestions: [RemiQuestionCardModel] {
        guard let focusedQuestionID else { return [] }
        return visibleQuestions.filter { $0.questionID == focusedQuestionID }
    }

    private var remainingQuestions: [RemiQuestionCardModel] {
        guard let focusedQuestionID else { return visibleQuestions }
        return visibleQuestions.filter { $0.questionID != focusedQuestionID }
    }

    private func questionCard(_ question: RemiQuestionCardModel) -> some View {
        RemiQuestionCard(
            model: question,
            onAnswer: { onAnswer(question.questionID, $0) },
            onSubmit: { onSubmit(question.questionID, $0) },
            onCancel: { onCancel(question.questionID) }
        )
        .id(question.questionID)
        .accessibilityFocused($accessibilityQuestionID, equals: question.questionID)
    }

    private var focusedQuestionID: String? { focusState.focused }

    private func focusQuestion(using proxy: ScrollViewProxy) {
        guard let focusedQuestionID,
              questions.contains(where: { $0.questionID == focusedQuestionID })
        else { return }
        pendingRestoreEntryID = nil
        stopFollowing()
        withAnimation(.easeInOut(duration: 0.25)) {
            proxy.scrollTo(focusedQuestionID, anchor: .center)
        }
        accessibilityQuestionID = focusedQuestionID
    }

    private func scrollToSearchResult(_ entryID: String?, using proxy: ScrollViewProxy) {
        guard let entryID else { return }
        stopFollowing()
        withAnimation(.easeInOut(duration: 0.2)) {
            proxy.scrollTo(displayRowID(entryID), anchor: .center)
        }
    }

    private func closeSearch() {
        stopFollowing()
        isSearchPresented = false
        reviewState.reset()
        synchronizePins()
    }

    private func resetReview() {
        pendingRestoreEntryID = nil
        isSearchPresented = false
        reviewState.reset()
    }

    private func conversationID(viewID: String) -> String {
        viewID.isEmpty ? session.id : viewID
    }

    // While following, SwiftUI may report the visible target but must not receive a
    // position to restore: that would compete with scrolling to the tail.
    private var trackingPositionBinding: Binding<String?> {
        Binding(get: { nil }, set: { row in
            if let row { lastVisibleEntryID = row }
        })
    }

    private var followBinding: Binding<Bool> {
        Binding(get: { followsLatest }, set: { following in
            if following { followsLatest = true } else { stopFollowing() }
        })
    }

    private func stopFollowing() {
        guard followsLatest else { return }
        visibleEntryID = RemiScrollPositionPolicy.positionAfterFollowChange(
            followsLatest: false, visibleEntryID: visibleEntryID, lastVisibleEntryID: lastVisibleEntryID)
        followsLatest = false
    }

    private var orderedScrollTargetIDs: some Sequence<String> {
        [
            focusedQuestions.map(\.questionID),
            presentation.displayRowIDs(expanded: expandedEntryIDs),
            remainingQuestions.map(\.questionID),
        ].joined()
    }

    private func preserveReview(for conversationID: String) {
        RemiScrollPositionPolicy.saveReview(in: &reviewMemory, for: conversationID,
            reviewState: reviewState, visibleEntryID: pendingRestoreEntryID ?? visibleEntryID,
            followsLatest: followsLatest, isSearchPresented: isSearchPresented)
    }

    private func restoreReview(for conversationID: String) {
        conversationGeneration += 1
        expandedMessageIDs.removeAll()
        let snapshot = reviewMemory.snapshot(for: conversationID)
        reviewState = snapshot.reviewState
        pendingRestoreEntryID = snapshot.visibleEntryID
        visibleEntryID = nil
        lastVisibleEntryID = nil
        isSearchPresented = snapshot.isSearchPresented
        followsLatest = snapshot.visibleEntryID == nil && !snapshot.isSearchPresented
    }

    private var needsInitialRestore: Bool { pendingRestoreEntryID != nil }

    private func finishInitialRestore() {
        // A later chunk can change the saved entry's group or bring the entry into view.
        guard needsInitialRestore, !selectedTranscriptIsLoading,
              !presentation.rows.isEmpty || !visibleQuestions.isEmpty,
              let entryID = pendingRestoreEntryID else { return }
        let restoredID = displayRowID(entryID)
        visibleEntryID = restoredID
        lastVisibleEntryID = restoredID
        pendingRestoreEntryID = nil
    }

    private func scheduleScrollToLatest(using proxy: ScrollViewProxy) {
        Task { @MainActor in
            await Task.yield()
            scrollToLatest(using: proxy)
        }
    }

    private func scrollToLatest(using proxy: ScrollViewProxy) {
        guard followsLatest, !isSearchPresented, focusedQuestionID == nil,
              latestActivityID != nil else { return }
        proxy.scrollTo(RemiTranscriptScrollTarget.latest, anchor: .bottom)
    }
}

private struct SessionNavigationBarBehavior: ViewModifier {
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilitySwitchControlEnabled) private var switchControl
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(iOS 27.0, *) {
            content.toolbarMinimizationBehavior(behavior, for: .navigationBar)
        } else {
            content
        }
    }

    @available(iOS 27.0, *)
    private var behavior: ToolbarMinimizationBehavior {
        let minimizes = RemiNavigationBarPolicy.minimizesOnScroll(
            voiceOver: voiceOver,
            switchControl: switchControl,
            accessibilitySize: dynamicTypeSize.isAccessibilitySize
        )
        return minimizes ? .onScrollDown : .never
    }
}

private struct ConversationPicker: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let views: [SessionViewMeta]
    @Binding var selectedViewID: String

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: RemiTheme.Spacing.xs))
            : AnyLayout(HStackLayout(alignment: .center, spacing: RemiTheme.Spacing.s))

        layout {
            Label("Conversations", systemImage: "bubble.left.and.bubble.right")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.secondary)

            ScrollView(.horizontal) {
                HStack(spacing: RemiTheme.Spacing.xs) {
                    RemiConversationChip(
                        title: "Main",
                        systemImage: "bubble.left.fill",
                        active: true,
                        selected: selectedViewID.isEmpty
                    ) { selectedViewID = "" }
                    // What is running is next to Main, however many finished ones there are.
                    ForEach(conversations.tabs) { view in
                        RemiConversationChip(
                            title: conversations.title(for: view),
                            systemImage: "person.2.fill",
                            active: view.active,
                            selected: selectedViewID == view.agentId
                        ) { selectedViewID = view.agentId }
                    }
                }
                .padding(.vertical, 2)
            }
            .scrollIndicators(.hidden)

            // Outside the scrolling chips, so it is always in reach however many are running.
            if !conversations.earlier.isEmpty { earlierMenu }
        }
    }

    private var conversations: RemiConversationTabs {
        RemiConversationTabs(views: views, selectedViewID: selectedViewID)
    }

    /// Finished conversations. They stay reachable, but do not take a chip each.
    private var earlierMenu: some View {
        Menu {
            ForEach(conversations.earlier) { view in
                Button(conversations.title(for: view), systemImage: "person.2.fill") {
                    selectedViewID = view.agentId
                }
            }
        } label: {
            Text("Earlier \(conversations.earlier.count)")
                .font(.subheadline.weight(.semibold))
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                .padding(.horizontal, RemiTheme.Spacing.s)
                .background(RemiTheme.Color.elevatedSurface, in: Capsule())
                .overlay { Capsule().stroke(RemiTheme.Color.hairline, lineWidth: 1) }
                .contentShape(.rect)
        }
        .accessibilityLabel("Earlier conversations, \(conversations.earlier.count)")
        .accessibilityHint("Finished subagent conversations")
    }
}

private struct PhoneConversationLoadingState: View {
    var body: some View {
        VStack(spacing: RemiTheme.Spacing.s) {
            ProgressView()
            Text("Loading conversation")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, RemiTheme.Spacing.xl)
        .accessibilityElement(children: .combine)
    }
}

private struct PhoneConversationEmptyState: View {
    let isSubagent: Bool
    let isFinished: Bool

    var body: some View {
        ContentUnavailableView(
            title,
            systemImage: systemImage,
            description: Text(description)
        )
        .frame(maxWidth: .infinity)
        .padding(.vertical, RemiTheme.Spacing.xl)
    }

    private var title: String {
        if isFinished { return "No recorded conversation" }
        return isSubagent ? "Conversation not available yet" : "Waiting for activity"
    }

    private var systemImage: String {
        if isFinished { return "checkmark.circle" }
        return isSubagent ? "person.2" : "bubble.left.and.bubble.right"
    }

    private var description: String {
        if isFinished { return "This finished session has no transcript entries to review." }
        return isSubagent
            ? "This subagent has not written its first message yet."
            : "Agent messages, tool activity, and questions will appear here."
    }
}

private struct SessionIdentityHeader: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let machineName: String
    let project: String
    let harness: String
    let status: RemiSessionStatus
    /// The session's profile (#1788); nil when its machine lacks `session_profiles`.
    var profile: RemiSessionProfileBadge?
    /// Configured model and optional effort reported by the session (ADR 0056).
    var controls: SessionControls?
    var contextUsage: SessionContextUsage?
    /// What a tap on the profile opens; nil where the machine reports no usage.
    var profileUsage: RemiSessionProfileUsage?
    var usage: SessionUsageSignal?

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: RemiTheme.Spacing.s))
            : AnyLayout(HStackLayout(alignment: .top, spacing: RemiTheme.Spacing.s))

        layout {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                SessionLocation(
                    machineName: machineName,
                    project: project,
                    harness: RemiHarnessDisplay.name(harness)
                )
                if let profile {
                    RemiSessionProfileHeader(badge: profile, usage: profileUsage)
                        .foregroundStyle(.secondary)
                }
                if let usage, usage.isWait {
                    RemiSessionUsageLabel(usage)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                RemiSessionModelHeader(controls: controls)
                    .foregroundStyle(.secondary)
                RemiSessionContextLabel(contextUsage)
            }
            .layoutPriority(1)

            if !dynamicTypeSize.isAccessibilitySize {
                Spacer(minLength: RemiTheme.Spacing.xs)
            }

            RemiStatusBadge(status: status)
        }
        .padding(.bottom, RemiTheme.Spacing.xxs)
    }
}

private struct SessionLocation: View {
    let machineName: String
    let project: String
    let harness: String

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: RemiTheme.Spacing.m) {
                SessionMetadataLabel(value: machineName, systemImage: "desktopcomputer")
                    .fixedSize(horizontal: true, vertical: false)
                SessionMetadataLabel(value: project, systemImage: "folder")
                    .fixedSize(horizontal: true, vertical: false)
                SessionMetadataLabel(value: harness, systemImage: "cpu")
                    .fixedSize(horizontal: true, vertical: false)
            }

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                SessionMetadataLabel(value: machineName, systemImage: "desktopcomputer")
                SessionMetadataLabel(value: project, systemImage: "folder")
                SessionMetadataLabel(value: harness, systemImage: "cpu")
            }
        }
    }
}

private struct SessionMetadataLabel: View {
    let value: String
    let systemImage: String

    var body: some View {
        Label {
            Text(value)
                .lineLimit(1)
        } icon: {
            Image(systemName: systemImage)
        }
        .font(.subheadline)
        .foregroundStyle(.secondary)
    }
}
