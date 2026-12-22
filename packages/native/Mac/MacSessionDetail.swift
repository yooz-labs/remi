import AppKit
import RemiKit
import RemiUI
import SwiftUI

struct MacSessionDetail: View {
    let session: RemiSessionSummary
    let transcript: [RemiTranscriptEntry]
    let questions: [RemiQuestionCardModel]
    let views: [SessionViewMeta]
    let viewsLoaded: Bool
    let transcriptForView: (String) -> [RemiTranscriptEntry]
    let isLoadingTranscript: (String) -> Bool
    let onSelectView: (String) -> Void
    let onAnswer: (String, String) -> Void
    let onSubmit: (String, [RemiQuestionStepSelection]) -> Void
    let onCancel: (String) -> Void
    let onSend: (String) async -> Bool
    let onDismissOutgoing: (String) -> Void
    let onResume: (() -> Void)?
    let onTerminate: () -> Void
    let onDraftChange: (String) -> Void
    let panes: MacSessionPanes
    let imageAttachment: MacSessionImageAttachment?
    /// Reconnects structured chat for this session.
    let onStructuredChatReconnect: (() -> Void)?
    /// Take over or hand back this delegated worker (M2); nil shows the badge without a control.
    let onSubagentControl: ((SubagentControlAction) -> Void)?

    @State private var draft: String
    @State private var selectedViewID = ""
    @State private var sessionCoordinator = RemiMacPaneSessionCoordinator(viewerRegistry: .shared)
    @State private var sendController = RemiSessionSendController()
    @State private var photoPickerPresentationID: UUID?
    @State private var filePickerPresentationID: UUID?
    @State private var localImagePickerError: String?
    @State private var focusedQuestionID: String?
    @State private var confirmingTermination = false
    @State private var isSearchPresented = false
    @State private var searchFocusRequest = 0
    @State private var reviewState = RemiTranscriptReviewState()
    @State private var reviewMemory = RemiConversationReviewMemory()
    @State private var visibleEntryID: String?
    @State private var lastVisibleEntryID: String?
    @State private var expandedEntryIDs: Set<String> = []
    @State private var transcriptRows: [RemiTranscriptRow] = []
    @State private var followsLatest = true
    @State private var atLatest = true
    @State private var latestScrollRequest = 0
    @State private var reviewSessionID: String
    @AccessibilityFocusState private var accessibilityQuestionID: String?

    init(
        session: RemiSessionSummary,
        transcript: [RemiTranscriptEntry],
        questions: [RemiQuestionCardModel],
        views: [SessionViewMeta] = [],
        viewsLoaded: Bool = true,
        initialConversationID: String? = nil,
        initialQuestionID: String? = nil,
        transcriptForView: @escaping (String) -> [RemiTranscriptEntry] = { _ in [] },
        isLoadingTranscript: @escaping (String) -> Bool = { _ in false },
        onSelectView: @escaping (String) -> Void = { _ in },
        onAnswer: @escaping (String, String) -> Void = { _, _ in },
        onSubmit: @escaping (String, [RemiQuestionStepSelection]) -> Void = { _, _ in },
        onCancel: @escaping (String) -> Void = { _ in },
        onSend: @escaping (String) async -> Bool = { _ in true },
        onDismissOutgoing: @escaping (String) -> Void = { _ in },
        onResume: (() -> Void)? = nil,
        onTerminate: @escaping () -> Void = {},
        initialDraft: String = "",
        onDraftChange: @escaping (String) -> Void = { _ in },
        panes: MacSessionPanes = .chatOnly,
        imageAttachment: MacSessionImageAttachment? = nil,
        onStructuredChatReconnect: (() -> Void)? = nil,
        onSubagentControl: ((SubagentControlAction) -> Void)? = nil
    ) {
        self.onStructuredChatReconnect = onStructuredChatReconnect
        self.onSubagentControl = onSubagentControl
        _draft = State(initialValue: initialDraft)
        self.onDraftChange = onDraftChange
        self.panes = panes
        self.imageAttachment = imageAttachment
        self.session = session
        self.transcript = transcript
        self.questions = questions
        self.views = views
        self.viewsLoaded = viewsLoaded
        _selectedViewID = State(initialValue: initialConversationID ?? "")
        _focusedQuestionID = State(initialValue: initialQuestionID)
        _reviewSessionID = State(initialValue: session.id)
        self.transcriptForView = transcriptForView
        self.isLoadingTranscript = isLoadingTranscript
        self.onSelectView = onSelectView
        self.onAnswer = onAnswer
        self.onSubmit = onSubmit
        self.onCancel = onCancel
        self.onSend = onSend
        self.onDismissOutgoing = onDismissOutgoing
        self.onResume = onResume
        self.onTerminate = onTerminate
    }

    /// A delegated worker's badge and Take over control, and a parent's worker update (M2).
    @ViewBuilder private var subagentHeader: some View {
        if session.subagent != nil || session.subagentAttention != nil {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxs) {
                if let subagent = session.subagent {
                    RemiSubagentBar(subagent, onControl: onSubagentControl)
                }
                if let attention = session.subagentAttention {
                    RemiSubagentAttentionLabel(attention)
                }
            }
            .padding(.horizontal, RemiTheme.Spacing.m)
            .padding(.vertical, RemiTheme.Spacing.xxs)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            MacSessionToolbarHeader(
                session: session,
                offeredPanes: panes.offeredPanes,
                terminalUnavailableReason: panes.availability.terminalUnavailableReason(
                    isLiveSession: session.isLive,
                    harness: session.harness,
                    acceptsTypedChat: session.acceptsTypedChat,
                    chatMode: session.chatMode
                ),
                selectedPane: paneSelectionBinding,
                onCopyID: { copyToPasteboard(session.id) },
                onCopyDirectory: { copyToPasteboard(session.projectPath) },
                onResume: onResume,
                onTerminate: { confirmingTermination = true },
                canJumpToFirst: sessionCoordinator.selectedPane == .chat && firstActivityID != nil && firstActivityID.map(displayRowID) != visibleEntryID,
                canJumpToLatest: sessionCoordinator.selectedPane == .chat && latestActivityID != nil && !atLatest,
                onJumpToFirst: jumpToFirstActivity,
                onJumpToLatest: jumpToLatestActivity
            )
            subagentHeader
            if sessionCoordinator.selectedPane == .chat && !views.isEmpty {
                MacConversationPicker(views: views, selectedViewID: $selectedViewID)
                    .padding(.horizontal, RemiTheme.Spacing.m)
                    .padding(.vertical, RemiTheme.Spacing.xxs)
            }
            Divider()

            paneContent
        }
        .onChange(of: panes.route, initial: true) { _, _ in
            localImagePickerError = nil
            synchronizeSessionCoordinator()
        }
        .onChange(of: panes.availability) { _, _ in
            synchronizeSessionCoordinator()
        }
        .onAppear {
            sendController.observeDraft(draft)
        }
        .onDisappear {
            leaveCurrentSession()
        }
        .onChange(of: draft) { _, text in
            sendController.observeDraft(text)
            onDraftChange(text)
        }
        .onChange(of: selectedViewID) { oldValue, newValue in
            focusedQuestionID = nil
            accessibilityQuestionID = nil
            guard reviewSessionID == session.id else {
                reviewSessionID = session.id
                restoreReview(for: conversationID(viewID: newValue))
                onSelectView(newValue.isEmpty ? session.id : newValue)
                return
            }
            preserveReview(for: conversationID(viewID: oldValue))
            restoreReview(for: conversationID(viewID: newValue))
            onSelectView(newValue.isEmpty ? session.id : newValue)
        }
        .onChange(of: session.id) { _, _ in
            reviewMemory.reset()
            resetReview()
            visibleEntryID = nil
            lastVisibleEntryID = nil
            followsLatest = true
            latestScrollRequest += 1
            if selectedViewID.isEmpty {
                reviewSessionID = session.id
            } else {
                selectedViewID = ""
            }
        }
        .onChange(of: viewsLoaded, initial: true) { _, loaded in
            guard loaded else { return }
            reconcileConversationSelection()
        }
        .onChange(of: views.map(\.agentId)) { _, _ in
            guard viewsLoaded else { return }
            reconcileConversationSelection()
        }
        .confirmationDialog(
            // The full name: this confirms a destructive action, so it names the session exactly as the
            // hub does and does not shorten it by the machine prefix (#1647).
            "Exit \(session.name)?",
            isPresented: $confirmingTermination,
            titleVisibility: .visible
        ) {
            Button("Exit session", role: .destructive, action: onTerminate)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The agent process and its Remi session will close. Its transcript remains available for later review.")
        }
        // A focused value, not a scene value: Find in Conversation only applies while focus is in
        // the conversation, so the session list's own search field keeps Command-F when the
        // list has focus. The toolbar's search button works regardless of focus.
        .focusedValue(
            \.macConversations,
            sessionCoordinator.selectedPane == .chat && !views.isEmpty ? MacConversationActions(move: { offset in
                selectedViewID = RemiConversationSelection.shiftedViewID(
                    selectedViewID: selectedViewID,
                    views: views,
                    offset: offset
                )
            }) : nil
        )
        .focusedValue(
            \.macFind,
            sessionCoordinator.selectedPane == .chat && RemiMacCommandAvailability.canFind(
                hasOpenConversation: true,
                entryCount: visibleTranscript.count
            ) ? MacFindActions(find: openSearch) : nil
        )
        .toolbar {
            if #available(macOS 26.1, *) {
                ToolbarItemGroup {
                    transcriptToolbarButtons
                }
                .visibilityPriority(.high)
            } else {
                ToolbarItemGroup {
                    transcriptToolbarButtons
                }
            }
        }
    }

    /// Navigation and search only mean something once there is a conversation to move through.
    @ViewBuilder
    private var transcriptToolbarButtons: some View {
        if sessionCoordinator.selectedPane == .chat && (!visibleTranscript.isEmpty || !visibleQuestions.isEmpty) {
            searchButton
        }
    }

    @ViewBuilder
    private var paneContent: some View {
        switch sessionCoordinator.selectedPane {
        case .chat, .files:
            chatPane
        case .terminal:
            MacSessionTerminalPane(
                panes: panes,
                startIssue: sessionCoordinator.terminalStartIssue,
                onRetry: retryTerminal,
                onReturnToChat: { selectPane(.chat) }
            )
        }
    }

    private var chatPane: some View {
        ScrollViewReader { proxy in
            VStack(spacing: 0) {
                if isSearchPresented {
                    RemiTranscriptSearchBar(
                        query: searchQueryBinding,
                        resultPosition: reviewState.resultPosition,
                        resultCount: reviewState.matchingEntryIDs.count,
                        onPrevious: { reviewState.selectPrevious() },
                        onNext: { reviewState.selectNext() },
                        onClose: closeSearch
                    )
                    .id(searchFocusRequest)
                }

                ScrollView {
                    LazyVStack(alignment: .leading, spacing: RemiTheme.Spacing.m) {
                        switch conversationPlaceholder {
                        case .loading:
                            MacConversationLoadingState()
                        case .empty:
                            MacConversationEmptyState(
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
                            rows: transcriptRows,
                            expandedEntryIDs: $expandedEntryIDs
                        ) { entry in
                            RemiTranscriptEntryView(
                                entry: entry,
                                onDismissOutgoing: onDismissOutgoing,
                                isSearchMatch: matchingEntryIDs.contains(entry.id),
                                isSelectedSearchMatch: reviewState.selectedEntryID == entry.id
                            )
                            .id(entry.id)
                            .contextMenu {
                                Button("Copy", systemImage: "doc.on.doc") {
                                    copyToPasteboard(entry.copyText)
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
                    .frame(maxWidth: 860)
                    .padding(.horizontal, RemiTheme.Spacing.m)
                    .padding(.top, RemiTheme.Spacing.m)
                    .frame(maxWidth: .infinity)
                    .scrollTargetLayout()
                }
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
                .onAppear {
                    focusQuestion(using: proxy)
                    scrollToLatest(using: proxy)
                }
                .onChange(of: questions.map(\.questionID)) { _, questionIDs in
                    guard let focusedQuestionID else { return }
                    if questionIDs.contains(focusedQuestionID) {
                        focusQuestion(using: proxy)
                    } else {
                        self.focusedQuestionID = nil
                        accessibilityQuestionID = nil
                    }
                }
                .onChange(of: reviewState.selectedEntryID) { _, entryID in
                    scrollToSearchResult(entryID, using: proxy)
                }
                .onChange(of: visibleTranscript) { previous, entries in
                    reviewState.refresh(entries: entries)
                    if previous.last?.id != entries.last?.id { scrollToLatest(using: proxy) }
                }
                .onChange(of: latestScrollRequest) { _, _ in scheduleScrollToLatest(using: proxy) }
                .onChange(of: groupingInput, initial: true) { _, input in
                    transcriptRows = input.rows
                    scheduleScrollToLatest(using: proxy)
                }
            }
        }
        .remiSessionInteractionBar(
            draft: $draft,
            state: interactionState,
            terminalAvailable: panes.availability.terminal.isAvailable,
            structuredChat: session.structuredChat,
            onReconnect: onStructuredChatReconnect,
            atLatest: atLatest,
            onJumpToLatest: jumpToLatestActivity,
            imageAttachment: imageAttachmentActions,
            sendController: sendController,
            onSend: onSend,
            onInterrupt: nil
        )
        .macImageAttachmentPickers(
            attachment: imageAttachment,
            coordinator: sessionCoordinator,
            allowsDrop: allowsImageDrop,
            photoPickerPresentationID: $photoPickerPresentationID,
            filePickerPresentationID: $filePickerPresentationID,
            localErrorMessage: $localImagePickerError
        )
    }

    private var paneSelectionBinding: Binding<RemiSessionPane> {
        Binding(
            get: { sessionCoordinator.selectedPane },
            set: { selectPane($0) }
        )
    }

    private func synchronizeSessionCoordinator() {
        sessionCoordinator.synchronize(
            route: panes.route,
            availability: panes.availability,
            openTerminal: panes.openTerminal,
            leaveTerminal: panes.leaveTerminalForRoute,
            releaseAdmission: { token in imageAttachment?.onReleaseSelection(token) },
            imagePhase: { route in imageAttachment?.imagePhaseForRoute(route) ?? .idle },
            retireInFlightStaging: { route in imageAttachment?.onRetireInFlightStaging(route) },
            onRevokePresentedPickers: {
                photoPickerPresentationID = nil
                filePickerPresentationID = nil
            }
        )
    }

    private func selectPane(_ pane: RemiSessionPane) {
        sessionCoordinator.selectPane(
            pane,
            route: panes.route,
            availability: panes.availability,
            openTerminal: panes.openTerminal,
            leaveTerminal: panes.leaveTerminalForRoute
        )
    }

    private func retryTerminal() {
        sessionCoordinator.retryTerminal(
            route: panes.route,
            openTerminal: panes.openTerminal
        )
    }

    private func leaveCurrentSession() {
        sessionCoordinator.leaveCurrentSession(
            leaveTerminal: panes.leaveTerminalForRoute,
            releaseAdmission: { token in imageAttachment?.onReleaseSelection(token) },
            imagePhase: { route in imageAttachment?.imagePhaseForRoute(route) ?? .idle },
            retireInFlightStaging: { route in imageAttachment?.onRetireInFlightStaging(route) },
            onRevokePresentedPickers: {
                photoPickerPresentationID = nil
                filePickerPresentationID = nil
            }
        )
    }

    private var allowsImageDrop: Bool {
        if case .liveMain = interactionState { return true }
        return false
    }

    private var imageAttachmentActions: RemiImageAttachmentActions? {
        guard let attachment = imageAttachment else { return nil }
        return RemiImageAttachmentActions(
            state: attachment.state,
            unavailableReason: attachment.unavailableReason,
            canSendImageOnly: attachment.canSendImageOnly,
            onChoosePhoto: {
                MacImageAttachmentPickerModifier.beginPhotoPicker(
                    attachment: attachment,
                    coordinator: sessionCoordinator,
                    photoPickerPresentationID: $photoPickerPresentationID,
                    localErrorMessage: $localImagePickerError
                )
            },
            onChooseFile: {
                MacImageAttachmentPickerModifier.beginFilePicker(
                    attachment: attachment,
                    coordinator: sessionCoordinator,
                    filePickerPresentationID: $filePickerPresentationID,
                    localErrorMessage: $localImagePickerError
                )
            },
            onPasteImage: {
                MacImageAttachmentPickerModifier.beginPasteImage(
                    attachment: attachment,
                    coordinator: sessionCoordinator,
                    localErrorMessage: $localImagePickerError
                )
            },
            onCancel: { Task { await attachment.onCancel() } },
            onAddToDraft: { Task { await attachment.onAddToDraft() } },
            onClearStatus: { confirmed in Task { await attachment.onClearStatus(confirmed) } }
        )
    }

    /// What stands in for the entries: loading, empty, or nothing. Open questions count as content.
    private var conversationPlaceholder: RemiConversationPlaceholder {
        RemiConversationPlaceholder.resolve(
            isLoading: isLoadingTranscript(selectedViewID.isEmpty ? session.id : selectedViewID),
            hasEntries: !visibleTranscript.isEmpty || !visibleQuestions.isEmpty
        )
    }

    private func reconcileConversationSelection() {
        let resolved = RemiConversationSelection.reconciledViewID(
            selectedViewID: selectedViewID,
            views: views,
            viewsLoaded: viewsLoaded
        )
        if resolved != selectedViewID { selectedViewID = resolved }
    }

    private var searchButton: some View {
        Button("Search conversation", systemImage: "magnifyingglass", action: openSearch)
        .disabled(visibleTranscript.isEmpty)
        .help("Search conversation")
    }

    /// Also the Find in Conversation menu command; its shortcut lives there, not on the button.
    private func openSearch() {
        stopFollowing()
        isSearchPresented = true
        searchFocusRequest += 1
    }

    private func jumpToLatestActivity() {
        focusedQuestionID = nil
        accessibilityQuestionID = nil
        resetReview()
        followsLatest = true
        latestScrollRequest += 1
    }

    private func jumpToFirstActivity() {
        guard let firstActivityID else { return }
        stopFollowing()
        withAnimation(.easeInOut(duration: 0.2)) {
            visibleEntryID = displayRowID(firstActivityID)
        }
    }

    /// The entries the transcript groups and the ones it must keep visible (search matches).
    private var groupingInput: RemiTranscriptGroupingInput {
        RemiTranscriptGroupingInput(
            entries: visibleTranscript,
            pinnedEntryIDs: Set(reviewState.matchingEntryIDs)
        )
    }

    /// The id of the row showing `entryID`: the entry, or the collapsed tool group hiding it.
    private func displayRowID(_ entryID: String) -> String {
        RemiTranscriptGrouping.rowID(for: entryID, in: transcriptRows, expanded: expandedEntryIDs) ?? entryID
    }

    private var visibleTranscript: [RemiTranscriptEntry] {
        selectedViewID.isEmpty ? transcript : transcriptForView(selectedViewID)
    }

    private var latestActivityID: String? {
        RemiTranscriptNavigation.latestActivityID(
            entryIDs: visibleTranscript.map(\.id),
            questionIDs: visibleQuestions.map(\.questionID)
        )
    }

    private var firstActivityID: String? {
        RemiTranscriptNavigation.firstActivityID(
            entryIDs: visibleTranscript.map(\.id),
            questionIDs: visibleQuestions.map(\.questionID)
        )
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

    private var searchQueryBinding: Binding<String> {
        Binding(
            get: { reviewState.query },
            set: { reviewState.update(query: $0, entries: visibleTranscript) }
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

    private func focusQuestion(using proxy: ScrollViewProxy) {
        guard let focusedQuestionID,
              questions.contains(where: { $0.questionID == focusedQuestionID })
        else { return }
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

    private func copyToPasteboard(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    private func closeSearch() {
        stopFollowing()
        isSearchPresented = false
        reviewState.reset()
    }

    private func resetReview() {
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

    private var orderedScrollTargetIDs: [String] {
        focusedQuestions.map(\.questionID)
            + RemiTranscriptGrouping.displayRows(for: transcriptRows, expanded: expandedEntryIDs).map(\.id)
            + remainingQuestions.map(\.questionID)
    }

    private func preserveReview(for conversationID: String) {
        RemiScrollPositionPolicy.saveReview(in: &reviewMemory, for: conversationID,
            reviewState: reviewState, visibleEntryID: visibleEntryID,
            followsLatest: followsLatest, isSearchPresented: isSearchPresented)
    }

    private func restoreReview(for conversationID: String) {
        let snapshot = reviewMemory.snapshot(for: conversationID)
        reviewState = snapshot.reviewState
        // Map through the new conversation's own rows: a saved position inside a tool run
        // that is collapsed now points at its group.
        let restoredRows = RemiTranscriptGroupingInput(
            entries: visibleTranscript,
            pinnedEntryIDs: Set(snapshot.reviewState.matchingEntryIDs)
        ).rows
        visibleEntryID = snapshot.visibleEntryID.map {
            RemiTranscriptGrouping.rowID(for: $0, in: restoredRows, expanded: expandedEntryIDs) ?? $0
        }
        lastVisibleEntryID = visibleEntryID
        isSearchPresented = snapshot.isSearchPresented
        followsLatest = snapshot.visibleEntryID == nil && !snapshot.isSearchPresented
        if followsLatest { latestScrollRequest += 1 }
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

/// The conversations of the open session as tabs: Main, then every active subagent, so what is
/// running is one click away. Finished subagents are in the "Earlier" menu; the one that is open
/// always stays a tab. Previous and Next Conversation are in the Go menu.
private struct MacConversationPicker: View {
    let views: [SessionViewMeta]
    @Binding var selectedViewID: String

    var body: some View {
        ViewThatFits(in: .horizontal) {
            tabs
                .fixedSize(horizontal: true, vertical: false)
            // Many active subagents: the same tabs, scrolling, with no scroll bar.
            ScrollView(.horizontal) { tabs }
                .scrollIndicators(.never)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Conversations")
    }

    private var tabs: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            RemiConversationChip(
                title: "Main",
                systemImage: "bubble.left.fill",
                active: true,
                selected: selectedViewID.isEmpty,
                compact: true
            ) { selectedViewID = "" }

            ForEach(conversations.tabs) { view in
                RemiConversationChip(
                    title: conversations.title(for: view),
                    systemImage: "person.2.fill",
                    active: view.active,
                    selected: selectedViewID == view.agentId,
                    compact: true
                ) { selectedViewID = view.agentId }
            }

            if !conversations.earlier.isEmpty {
                earlierMenu
            }
        }
    }

    private var conversations: RemiConversationTabs {
        RemiConversationTabs(views: views, selectedViewID: selectedViewID)
    }

    private var earlierMenu: some View {
        Menu {
            ForEach(conversations.earlier) { view in
                Button {
                    selectedViewID = view.agentId
                } label: {
                    Label(conversations.title(for: view), systemImage: "person.2.fill")
                }
            }
        } label: {
            Text("Earlier \(conversations.earlier.count)")
                .font(.caption.weight(.semibold))
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .help("Finished subagent conversations")
    }
}

private struct MacConversationLoadingState: View {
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

private struct MacConversationEmptyState: View {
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

private struct MacSessionToolbarHeader: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let session: RemiSessionSummary
    let offeredPanes: [RemiSessionPane]
    /// Why Terminal is not offered, shown as a disabled menu item; nil when it is offered (T1).
    let terminalUnavailableReason: String?
    @Binding var selectedPane: RemiSessionPane
    let onCopyID: () -> Void
    let onCopyDirectory: () -> Void
    let onResume: (() -> Void)?
    let onTerminate: () -> Void
    let canJumpToFirst: Bool
    let canJumpToLatest: Bool
    let onJumpToFirst: () -> Void
    let onJumpToLatest: () -> Void

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: RemiTheme.Spacing.m) {
                sessionIdentity
                Spacer(minLength: RemiTheme.Spacing.m)
                sessionControls
            }

            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                sessionIdentity
                sessionControls
            }
        }
        .padding(.horizontal, RemiTheme.Spacing.m)
        .padding(.vertical, RemiTheme.Spacing.xs)
    }

    private var sessionIdentity: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
            Text(verbatim: session.displayTitle)
                .font(.headline)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: RemiTheme.Spacing.m) {
                    metadataLabel(session.machineName, systemImage: "desktopcomputer")
                    metadataLabel(session.project, systemImage: "folder")
                    metadataLabel(RemiHarnessDisplay.name(session.harness), systemImage: "cpu")
                }

                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    metadataLabel(session.machineName, systemImage: "desktopcomputer")
                    metadataLabel(session.project, systemImage: "folder")
                    metadataLabel(RemiHarnessDisplay.name(session.harness), systemImage: "cpu")
                }
            }

            if let profile = session.profileBadge {
                RemiSessionProfileHeader(badge: profile)
                    .foregroundStyle(.secondary)
            }
        }
        .layoutPriority(1)
    }

    private var sessionControls: some View {
        HStack(spacing: RemiTheme.Spacing.xs) {
            MacSessionPanePicker(offered: offeredPanes, selection: $selectedPane)
            RemiStatusBadge(status: session.status)
            if let onResume {
                Button(action: onResume) {
                    if session.isResuming {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("Resume", systemImage: "play.fill")
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(session.isResuming)
                .help("Resume this session")
            }
            Menu {
                if offeredPanes.count > 1 {
                    Section("View") {
                        ForEach(offeredPanes, id: \.self) { pane in
                            Button {
                                selectedPane = pane
                            } label: {
                                Label(
                                    MacSessionPanePicker.title(pane),
                                    systemImage: MacSessionPanePicker.systemImage(pane)
                                )
                            }
                            .disabled(pane == selectedPane)
                        }
                    }
                    Divider()
                }
                // Not toolbar buttons or Command-arrow shortcuts: those moved the text cursor in
                // the message field.
                Button("Jump to first activity", systemImage: "arrow.up.to.line", action: onJumpToFirst)
                    .disabled(!canJumpToFirst)
                Button("Jump to latest", systemImage: "arrow.down.to.line", action: onJumpToLatest)
                    .disabled(!canJumpToLatest)
                Divider()
                Button("Copy session ID", systemImage: "doc.on.doc", action: onCopyID)
                Button("Copy directory", systemImage: "folder", action: onCopyDirectory)
                // Terminal is never silently missing: when it cannot be offered, say why.
                if !offeredPanes.contains(.terminal), let terminalUnavailableReason {
                    Divider()
                    Button {} label: {
                        Label(
                            MacSessionPanePicker.title(.terminal),
                            systemImage: MacSessionPanePicker.systemImage(.terminal)
                        )
                        Text(terminalUnavailableReason)
                    }
                    .disabled(true)
                }
                if session.canTerminate {
                    Divider()
                    Button("Exit session", systemImage: "xmark.circle", role: .destructive) {
                        onTerminate()
                    }
                }
            } label: {
                Label("Session actions", systemImage: "ellipsis.circle")
                    .labelStyle(.iconOnly)
                    .frame(
                        minWidth: RemiTheme.Size.minimumTapTarget,
                        minHeight: RemiTheme.Size.minimumTapTarget
                    )
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .help("Session actions")
        }
    }

    private func metadataLabel(_ value: String, systemImage: String) -> some View {
        Label {
            Text(verbatim: value)
                .lineLimit(1)
        } icon: {
            Image(systemName: systemImage)
        }
        .font(.subheadline)
        .foregroundStyle(.secondary)
    }
}

#if DEBUG
private struct MacConversationTabsPreview: View {
    let views: [SessionViewMeta]
    @State private var selectedViewID = ""

    var body: some View {
        MacConversationPicker(views: views, selectedViewID: $selectedViewID)
            .padding()
            .frame(width: 520)
    }
}

#Preview("Conversation tabs") {
    VStack(alignment: .leading, spacing: 24) {
        MacConversationTabsPreview(views: [
            SessionViewMeta(agentId: "a1", agentType: "general-purpose", active: true),
            SessionViewMeta(agentId: "a2", agentType: "general-purpose", active: true),
            SessionViewMeta(agentId: "a3", agentType: "Explore", active: false),
            SessionViewMeta(agentId: "a4", agentType: "code-reviewer", active: false),
        ])
        MacConversationTabsPreview(views: [])
    }
    .padding()
}
#endif

#if DEBUG
#Preview("Subagent conversations") {
    MacSessionDetail(
        session: RemiSessionSummary(
            id: "native-ios",
            machineName: "Studio",
            name: "Native iOS",
            harness: "Claude",
            project: "remi",
            status: .needsYou,
            canTerminate: true
        ),
        transcript: RemiPreviewData.transcript,
        questions: [],
        views: [
            SessionViewMeta(agentId: "explore", agentType: "Explore", active: true),
            SessionViewMeta(agentId: "review", agentType: "Code reviewer", active: false),
        ],
        transcriptForView: { _ in RemiPreviewData.transcript }
    )
    .frame(width: 900, height: 650)
}

#Preview("Hub name and tool runs") {
    MacSessionDetail(
        session: RemiPreviewData.hubNamedSession,
        transcript: RemiPreviewData.toolRunTranscript,
        questions: [],
        views: [],
        transcriptForView: { _ in RemiPreviewData.toolRunTranscript }
    )
    .frame(width: 900, height: 650)
}
#endif
