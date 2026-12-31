import RemiKit
import SwiftUI

/// Optional direct-manipulation controls for a tile on the Mac command center.
/// The phone does not set these, so its card layout and gestures remain unchanged.
public struct RemiBoardTilePlacement {
    public var size: CGSize
    public var onMoveDrag: (_ translation: CGSize, _ ended: Bool) -> Void
    public var onResizeDrag: (_ translation: CGSize, _ ended: Bool) -> Void
    public var onResizeTopRightDrag: (_ translation: CGSize, _ ended: Bool) -> Void
    public var onCancelDrag: () -> Void
    public var onMoveBy: (CGSize) -> Void
    public var onResizeBy: (CGSize) -> Void

    public init(
        size: CGSize,
        onMoveDrag: @escaping (_ translation: CGSize, _ ended: Bool) -> Void,
        onResizeDrag: @escaping (_ translation: CGSize, _ ended: Bool) -> Void,
        onResizeTopRightDrag: @escaping (_ translation: CGSize, _ ended: Bool) -> Void,
        onCancelDrag: @escaping () -> Void,
        onMoveBy: @escaping (CGSize) -> Void,
        onResizeBy: @escaping (CGSize) -> Void
    ) {
        self.size = size
        self.onMoveDrag = onMoveDrag
        self.onResizeDrag = onResizeDrag
        self.onResizeTopRightDrag = onResizeTopRightDrag
        self.onCancelDrag = onCancelDrag
        self.onMoveBy = onMoveBy
        self.onResizeBy = onResizeBy
    }
}

/// Resizing controls; the screen decides which cards show the corner handles.
public struct RemiBoardCornerResize {
    /// Receives cumulative translation in global points since gesture start and topCorner; returns false for a concurrent drag.
    public var onDragChanged: (_ translation: CGSize, _ topCorner: Bool) -> Bool
    /// Receives final cumulative translation in global points since gesture start and whether the top corner fired.
    public var onDragEnded: (_ translation: CGSize, _ topCorner: Bool) -> Void
    /// Called instead of onDragEnded on system cancellation; topCorner identifies the handle whose preview to discard.
    public var onDragCancelled: (_ topCorner: Bool) -> Void
    /// The current displayed span, announced as "1 column wide" or "N columns wide".
    public var widthTitle: String
    /// Callers pass 0 for the axis they do not change; other values use -1 or +1.
    public var onStep: (_ spanDirection: Int, _ sizeDirection: Int) -> Void

    public init(
        widthTitle: String,
        onDragChanged: @escaping (_ translation: CGSize, _ topCorner: Bool) -> Bool,
        onDragEnded: @escaping (_ translation: CGSize, _ topCorner: Bool) -> Void,
        onDragCancelled: @escaping (_ topCorner: Bool) -> Void,
        onStep: @escaping (_ spanDirection: Int, _ sizeDirection: Int) -> Void
    ) {
        self.widthTitle = widthTitle
        self.onDragChanged = onDragChanged
        self.onDragEnded = onDragEnded
        self.onDragCancelled = onDragCancelled
        self.onStep = onStep
    }
}

/// Options a screen can set on a tile without the tile knowing the screen.
public struct RemiBoardTileExtras {
    /// The sizes the tile's menu offers; empty when the screen sets one density for every tile.
    public var sizeChoices: [RemiTileSize]
    /// What a long press previews, on platforms that have one.
    public var preview: (() -> AnyView)?
    /// A height for tiles that show the conversation, in place of the size's own
    /// ``RemiTileSize/estimatedHeight``. The size's heights (420 and 640) are made for the Mac's
    /// wide columns; a phone's one narrow column wraps text more and wants shorter cards (240
    /// and 440), so the phone screen sets its own. The tile scales it with the text size like
    /// its own heights, and can grow past it when the screen opts in or a question needs room.
    public var height: CGFloat?
    /// Set only by the Mac board for continuous sizing and direct-manipulation affordances.
    public var placement: RemiBoardTilePlacement?
    /// Lets a screen use this height as a minimum so the tile can grow with its content.
    public var growsToContent: Bool
    /// Optional corner handles for stepping a phone card's density; nil leaves other screens alone.
    public var cornerResize: RemiBoardCornerResize?
    /// Optional image-attachment availability on this Board tile (#1313). A Board tile never owns
    /// a parallel transfer; it explains unavailability or opens the owning session.
    public var imageAvailability: RemiBoardTileImageAvailability?
    /// Sends a delegated worker's Take over or Hand back (M2); nil shows no control.
    public var onSubagentControl: ((SubagentControlAction) -> Void)?
    public var onPrepareComposer: (() -> Void)?
    public var onReconnectComposer: (() -> Void)?
    /// Inline clear-the-computer-draft actions (#2008).
    public var clearComputerDraft: RemiComposerClearActions?
    /// Puts a refused message that its row keeps back into the empty message box, by its entry id.
    public var onPutBackOutgoing: ((String) -> Void)?
    /// Takes the image off the draft, as on the session screen.
    public var onRemoveImage: (() -> Void)?
    /// Opens the usage of the session's profile, from the menu; nil where the badge opens none.
    public var onShowUsage: (() -> Void)?

    public init(
        sizeChoices: [RemiTileSize] = [.compact, .regular, .large],
        height: CGFloat? = nil,
        preview: (() -> AnyView)? = nil,
        placement: RemiBoardTilePlacement? = nil,
        growsToContent: Bool = false,
        cornerResize: RemiBoardCornerResize? = nil,
        imageAvailability: RemiBoardTileImageAvailability? = nil,
        onSubagentControl: ((SubagentControlAction) -> Void)? = nil,
        onPrepareComposer: (() -> Void)? = nil,
        onReconnectComposer: (() -> Void)? = nil,
        clearComputerDraft: RemiComposerClearActions? = nil,
        onPutBackOutgoing: ((String) -> Void)? = nil,
        onRemoveImage: (() -> Void)? = nil,
        onShowUsage: (() -> Void)? = nil
    ) {
        self.onShowUsage = onShowUsage
        self.onSubagentControl = onSubagentControl
        self.onPrepareComposer = onPrepareComposer
        self.onReconnectComposer = onReconnectComposer
        self.clearComputerDraft = clearComputerDraft
        self.onPutBackOutgoing = onPutBackOutgoing
        self.onRemoveImage = onRemoveImage
        self.sizeChoices = sizeChoices
        self.height = height
        self.preview = preview
        self.placement = placement
        self.growsToContent = growsToContent
        self.cornerResize = cornerResize
        self.imageAvailability = imageAvailability
    }
}

/// The conditions under which a tile may grow beyond its nominal height.
public enum RemiBoardTileSizing {
    public static func growsToContent(optedIn: Bool, needsYou: Bool, hasQuestion: Bool) -> Bool {
        optedIn || (needsYou && hasQuestion)
    }
}

/// One session on the command center board: what it is, what it last said, whether it needs
/// the person, and a line to answer it from in place.
public struct RemiBoardTile<Question: View>: View {
    private let session: RemiSessionSummary
    private let tileKey: String
    private let size: RemiTileSize
    private let isPinned: Bool
    private let pendingMessageCount: Int
    /// The session's conversation so far; the tile shows the latest entries.
    private let entries: [RemiTranscriptEntry]
    /// The session's own draft, which its conversation screen shows too.
    private let draft: SessionDraft
    private let focus: FocusState<String?>.Binding
    private let onOpen: () -> Void
    private let onSend: (SessionSendIntent) async -> Bool
    private let onSetSize: (RemiTileSize) -> Void
    private let onTogglePin: () -> Void
    /// What dragging the tile's header carries (``RemiBoardOrder/payload(for:)``); nil makes the
    /// tile not draggable. Only the header drags, so selecting and dragging text in the
    /// conversation and the composer keep working.
    private let dragPayload: String?
    /// The session's waiting question, answered on the tile. Nil shows the plain notice.
    private let question: Question?
    private let extras: RemiBoardTileExtras
    private let externalSendState: Binding<RemiBoardTileSendState>?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    @AppStorage(RemiComposerSendShortcut.preferenceKey)
    private var sendShortcutRaw = RemiComposerSendShortcut.defaultValue.rawValue
    /// Local fallback keeps Mac tiles and other callers independent of screen-owned state.
    @State private var internalSendState = RemiBoardTileSendState()
    /// Grows the tile's fixed heights with the reader's text size, so large type is not clipped.
    @ScaledMetric(relativeTo: .body) private var heightScale: CGFloat = 1
    /// The question's natural height, so its area is as tall as it needs up to a cap.
    @State private var questionHeight: CGFloat = 0
    @State private var pinWidth: CGFloat = 0
    @State private var activityWidth: CGFloat = 0
    @State private var moveHovered = false
    @State private var hoveredResize: PlacementControl?
    @GestureState private var placementDragging = false
    @FocusState private var focusedPlacementControl: PlacementControl?

    private enum PlacementControl: Hashable {
        case move
        case resizeTop, resizeBottom
    }

    /// Creates a tile for one session.
    /// - Parameter sendState: Optional screen-owned send feedback; nil keeps the tile's local state.
    public init(
        session: RemiSessionSummary,
        tileKey: String,
        size: RemiTileSize,
        isPinned: Bool,
        pendingMessageCount: Int = 0,
        entries: [RemiTranscriptEntry] = [],
        draft: SessionDraft,
        focus: FocusState<String?>.Binding,
        onOpen: @escaping () -> Void,
        onSend: @escaping (SessionSendIntent) async -> Bool,
        onSetSize: @escaping (RemiTileSize) -> Void = { _ in },
        onTogglePin: @escaping () -> Void,
        dragPayload: String? = nil,
        question: Question? = nil,
        extras: RemiBoardTileExtras = RemiBoardTileExtras(),
        sendState: Binding<RemiBoardTileSendState>? = nil
    ) {
        self.session = session
        self.tileKey = tileKey
        self.size = size
        self.isPinned = isPinned
        self.pendingMessageCount = pendingMessageCount
        self.entries = entries
        self.draft = draft
        self.focus = focus
        self.onOpen = onOpen
        self.onSend = onSend
        self.onSetSize = onSetSize
        self.onTogglePin = onTogglePin
        self.dragPayload = dragPayload
        self.question = question
        self.extras = extras
        self.externalSendState = sendState
    }

    private var needsYou: Bool { session.status == .needsYou }
    private var sendState: RemiBoardTileSendState {
        get {
            RemiBoardTileStateRules.selectedSendState(
                external: externalSendState?.wrappedValue,
                fallback: internalSendState
            )
        }
        nonmutating set {
            if let externalSendState {
                externalSendState.wrappedValue = newValue
            } else {
                internalSendState = newValue
            }
        }
    }
    private var sendFailed: Bool { sendState.sendFailed }
    private var cornerResizeTrailingInset: CGFloat {
        guard extras.cornerResize != nil, extras.placement == nil else { return 0 }
        return RemiBoardCardResize.trailingControlInset
    }
    private var sendShortcut: RemiComposerSendShortcut {
        .resolve(rawValue: sendShortcutRaw)
    }

    private var canSend: Bool {
        !draft.isSending && RemiBoardTileStateRules.canSend(
            draft: draft.text, isLive: session.isLive, state: sendState,
            acceptsTypedChat: session.acceptsTypedChat, structuredChat: session.structuredChat != nil,
            composer: session.composer, imageHoldsText: session.imageHoldsText
        )
    }

    /// Nil for a compact row, which is as tall as its line.
    private var tileHeight: CGFloat? {
        if let placement = extras.placement { return placement.size.height }
        return size.showsFeed ? (extras.height ?? size.estimatedHeight) * heightScale : nil
    }
    /// Waiting questions and screens that opt in grow to their content instead of clipping it.
    private var growsToContent: Bool {
        RemiBoardTileSizing.growsToContent(
            optedIn: extras.growsToContent,
            needsYou: needsYou,
            hasQuestion: question != nil
        )
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            if extras.placement == nil {
                draggable(header)
            } else if let placement = extras.placement {
                header.contentShape(Rectangle())
                    .simultaneousGesture(DragGesture(minimumDistance: 3, coordinateSpace: .global)
                        .updating($placementDragging) { _, active, _ in active = true }
                        .onChanged { placement.onMoveDrag($0.translation, false) }
                        .onEnded { placement.onMoveDrag($0.translation, true) })
            }
            subagentLines
            if size.showsFeed {
                conversation
                waitingQuestion
                footer
            } else {
                rowSummary
            }
            if size.showsComposer {
                if session.isLive, !session.hasComposer { readOnlyNotice } else {
                    if let clear = session.composer?.clear {
                        RemiComposerClearNotice(
                            clear: clear,
                            actions: extras.clearComputerDraft ?? RemiComposerClearActions()
                        )
                        .padding(.trailing, cornerResizeTrailingInset)
                    }
                    quickComposer
                    composerStatus
                }
            }
        }
        .padding(RemiTheme.Spacing.s)
        #if os(macOS)
        .remiEscapeScope()
        #endif
        .modifier(BoardTileSizing(
            placement: extras.placement,
            height: tileHeight,
            growsToContent: growsToContent
        ))
        .background(tileBackground, in: .rect(cornerRadius: RemiTheme.Radius.control))
        .overlay { border }
        .overlay(alignment: .topTrailing) { resizeHandle(top: true) }
        .overlay(alignment: .bottomTrailing) { resizeHandle(top: false) }
        .overlay(alignment: .topTrailing) { cornerResizeHandle(top: true) }
        .overlay(alignment: .bottomTrailing) { cornerResizeHandle(top: false) }
        .modifier(TileMenu(menu: menu, preview: extras.preview))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(accessibilityLabel)
        .onChange(of: placementDragging) { _, active in
            if !active { extras.placement?.onCancelDrag() }
        }
        .task(id: session.composerTransportID) {
            if session.composer != nil || session.structuredChat != nil { extras.onPrepareComposer?() }
        }
        .onDisappear { extras.placement?.onCancelDrag() }
    }

    // MARK: parts

    @ViewBuilder private func draggable<Content: View>(_ content: Content) -> some View {
        if let dragPayload {
            content.draggable(dragPayload)
        } else {
            content
        }
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: RemiTheme.Spacing.xs) {
            RemiStatusDot(status: session.status)
            headerTitle
            if isPinned {
                Image(systemName: "pin.fill")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Pinned")
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { pinWidth = $0 }
            }
            if let activity {
                Text(activity, style: .relative)
                    .font(RemiTheme.Typography.metadata)
                    .foregroundStyle(.tertiary)
                    .monospacedDigit()
                    .lineLimit(1)
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { activityWidth = $0 }
            }
            if extras.placement != nil { movementGrip }
        }
        .padding(.trailing, cornerResizeTrailingInset == 0 ? 0 : RemiTheme.Spacing.xs)
        .padding(.trailing, cornerResizeTrailingInset)
    }

    private var activity: Date? { RemiBoardOrder.activityDate(session.lastActivity) }

    /// The pin and the time stand beside the title only, so the lines below it also use their width.
    private var widthBelowActivity: CGFloat {
        (isPinned ? pinWidth + RemiTheme.Spacing.xs : 0) + (activity == nil ? 0 : activityWidth + RemiTheme.Spacing.xs)
    }

    private var headerTitleContent: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(session.name).font(.headline).lineLimit(1)
            headerDetails.padding(.trailing, -widthBelowActivity)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
    }

    private var headerDetails: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let usage = session.usage, !usage.isWait {
                // Beside the subtitle when both fit whole, else below it; gone only when the tile is
                // narrower than the marker.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: RemiTheme.Spacing.xs) {
                        subtitleLine
                        usageLabel(usage)
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        subtitleLine.frame(minWidth: 0, idealWidth: 0, maxWidth: .infinity, alignment: .leading)
                        usageLabel(usage)
                    }
                    subtitleLine
                }
            } else {
                subtitleLine
                if let usage = session.usage {
                    usageLabel(usage)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Hidden, because the tile's own label says it, also when the tile is too narrow to show it.
    private func usageLabel(_ usage: SessionUsageSignal) -> some View {
        RemiSessionUsageLabel(usage)
            .font(RemiTheme.Typography.metadata)
            .foregroundStyle(.secondary)
            .accessibilityHidden(true)
    }

    private var subtitleLine: some View {
        Text(subtitle).font(RemiTheme.Typography.metadata).foregroundStyle(.secondary).lineLimit(1)
    }

    @ViewBuilder private var headerTitle: some View {
        if extras.placement != nil {
            headerTitleContent
                .onTapGesture(perform: onOpen)
                .focusable()
                .onKeyPress(.return) { onOpen(); return .handled }
                .onKeyPress(.space) { onOpen(); return .handled }
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { onOpen() }
                .accessibilityHint("Opens the whole conversation")
        } else {
            Button(action: onOpen) { headerTitleContent }
                .buttonStyle(.plain)
                .accessibilityHint("Opens the whole conversation")
        }
    }

    /// A delegated worker's badge and control, and a parent's worker indication (M2). Both sit
    /// under the header in every size, so a compact row still says whose worker it is.
    @ViewBuilder private var subagentLines: some View {
        if let subagent = session.subagent {
            RemiSubagentBar(subagent, compact: true, onControl: extras.onSubagentControl)
                .padding(.trailing, cornerResizeTrailingInset)
        }
        if let attention = session.subagentAttention {
            Button(action: onOpen) { RemiSubagentAttentionLabel(attention) }
                .buttonStyle(.plain)
                .accessibilityHint("Opens the whole conversation")
                .padding(.trailing, cornerResizeTrailingInset)
        }
    }

    /// The latest of the conversation, newest at the bottom, fading out at the top.
    @ViewBuilder private var conversation: some View {
        let shown = RemiBoardOrder.feed(entries, size: size)
        if shown.isEmpty {
            Button(action: onOpen) {
                Text(emptyConversationText)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(size.messageLines)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the whole conversation")
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                    ForEach(shown) { entry in
                        FeedLine(entry: entry.escapedForDisplay, onPutBack: extras.onPutBackOutgoing)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .defaultScrollAnchor(.bottom)
            .scrollIndicators(.hidden)
            .frame(maxHeight: .infinity)
            .mask(
                LinearGradient(
                    stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.12)],
                    startPoint: .top, endPoint: .bottom
                )
            )
        }
    }

    /// The one line a compact row shows: the question notice, else the latest thing said.
    @ViewBuilder private var rowSummary: some View {
        if needsYou {
            waitingNotice
                .padding(.trailing, cornerResizeTrailingInset == 0 ? 0 : RemiTheme.Spacing.xs)
                .padding(.trailing, cornerResizeTrailingInset)
        } else {
            Button(action: onOpen) {
                Text(latestLine)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the whole conversation")
            .padding(.trailing, cornerResizeTrailingInset == 0 ? 0 : RemiTheme.Spacing.xs)
            .padding(.trailing, cornerResizeTrailingInset)
        }
    }

    /// The latest entry as one escaped line; a not-yet-confirmed message reads like a sent one.
    private var latestLine: String {
        switch entries.last?.escapedForDisplay {
        case .user(_, let text), .pending(_, let text, _), .agent(_, let text), .error(_, let text): text
        case .delegated(_, let text, let attribution): "\(attribution.label): \(text)"
        case .tool(_, let name, let summary): "\(name) \(summary)"
        case nil: RemiDisplayText.escape(emptyConversationText)
        }
    }

    private var emptyConversationText: String {
        if let message = session.lastMessage, !message.isEmpty { return message }
        return session.isLive ? "Waiting for the conversation…" : "This session has finished."
    }

    /// A question waiting on the person, answered on the tile. It takes the room it needs up to
    /// a cap and scrolls beyond that, so a long question cannot push the conversation away.
    @ViewBuilder private var waitingQuestion: some View {
        if needsYou, let question {
            if extras.placement != nil {
                ScrollView {
                    question.frame(maxWidth: .infinity)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(minHeight: 1, maxHeight: .infinity)
                .layoutPriority(1)
            } else {
                ScrollView {
                    question
                        .frame(maxWidth: .infinity)
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { questionHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(max(questionHeight, 1), (size == .compact ? 180 : 260) * heightScale))
            }
            if session.openQuestionCount > 1 {
                Text("\(session.openQuestionCount - 1) more waiting. Open the conversation to see them.")
                    .font(RemiTheme.Typography.metadata)
                    .foregroundStyle(.secondary)
            }
        } else if needsYou {
            waitingNotice
        }
    }

    /// The plain notice, a button that opens the conversation to answer there.
    private var waitingNotice: some View {
        Button(action: onOpen) {
            Label(
                session.openQuestionCount > 1 ? "\(session.openQuestionCount) questions waiting" : "Waiting for you",
                systemImage: "questionmark.bubble.fill"
            )
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(RemiTheme.Color.attentionInk)
            .padding(.horizontal, RemiTheme.Spacing.xs)
            .padding(.vertical, RemiTheme.Spacing.xxs)
            .background(RemiTheme.Color.attention, in: Capsule())
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens the whole conversation")
    }

    @ViewBuilder private var footer: some View {
        if sendFailed, session.composer == nil {
            Label("Not sent. Your text is still here.", systemImage: "exclamationmark.triangle.fill")
                .font(RemiTheme.Typography.metadata)
                .foregroundStyle(.secondary)
        } else if pendingMessageCount > 0 {
            Label(
                pendingMessageCount == 1 ? "1 message not shown yet" : "\(pendingMessageCount) messages not shown yet",
                systemImage: "paperplane"
            )
            .font(RemiTheme.Typography.metadata)
            .foregroundStyle(.secondary)
        }
    }

    /// In place of the composer for a live session without native chat delivery: no text
    /// field, so focus never lands on a disabled one.
    private var readOnlyNotice: some View {
        Group {
            if let composer = session.composer {
                RemiComposerSentence(composer: composer, onReconnect: extras.onReconnectComposer)
            } else if let structuredChat = session.structuredChat {
                RemiStructuredChatNotice(state: structuredChat, onReconnect: extras.onReconnectComposer)
            } else {
                Label(RemiReadOnlyChat.notice(harness: session.harness), systemImage: RemiReadOnlyChat.symbol(harness: session.harness))
                    .foregroundStyle(.secondary)
            }
        }
            .font(RemiTheme.Typography.metadata)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, RemiTheme.Spacing.xs)
            .padding(.vertical, RemiTheme.Spacing.xs)
            .background(.background.opacity(0.7), in: .rect(cornerRadius: RemiTheme.Radius.compact))
            .padding(.trailing, cornerResizeTrailingInset)
    }

    /// The same chip and sentence as on the session screen, where an image is added.
    @ViewBuilder private var composerStatus: some View {
        if let composer = session.composer {
            RemiComposerImageChip(image: composer.image, onRemove: extras.onRemoveImage)
            RemiComposerSentence(composer: composer, showsWaitingPrompt: true, onReconnect: extras.onReconnectComposer)
                .padding(.trailing, cornerResizeTrailingInset)
        } else if session.imageHoldsText {
            RemiHeldImage(onRemove: extras.onRemoveImage).padding(.trailing, cornerResizeTrailingInset)
        }
    }

    private var quickComposer: some View {
        HStack(alignment: .bottom, spacing: RemiTheme.Spacing.xs) {
            if let composer = session.composer {
                if composer.takesImages {
                    RemiImageAttachmentButton(compact: true, availability: .openSession, onOpenSession: onOpen)
                }
            } else if session.structuredChat == nil, RemiImageAttachmentNotice.isOffered(isLiveMain: session.isLive) {
                RemiImageAttachmentButton(
                    compact: true,
                    availability: extras.imageAvailability,
                    onOpenSession: onOpen
                )
            }
            TextField(session.isLive ? "Message" : "Finished", text: draft.binding, axis: .vertical)
                .textFieldStyle(.plain)
                .lineLimit(1...4)
                .focused(focus, equals: tileKey)
                .disabled(!session.isLive)
                .onKeyPress(.return, phases: [.down, .repeat]) { press in
                    let action = RemiComposerReturnKey.action(
                        modifiers: press.modifiers,
                        canSend: canSend,
                        isComposing: RemiComposerReturnKey.isComposingText,
                        shortcut: sendShortcut
                    )
                    switch action {
                    case .send:
                        if press.phase == .down { send() }
                        return .handled
                    case .ignore: return .handled
                    case .passThrough: return .ignored
                    }
                }
                #if os(macOS)
                .onSubmit {
                    if RemiComposerReturnKey.action(
                        modifiers: RemiComposerReturnKey.heldModifiers,
                        canSend: canSend,
                        isComposing: RemiComposerReturnKey.isComposingText,
                        shortcut: sendShortcut
                    ) == .send { send() }
                }
                .submitLabel(.send)
                #endif
            Button(action: send) {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.title3)
                    #if os(iOS)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(.rect)
                    #endif
            }
            .buttonStyle(.plain)
            .foregroundStyle(canSend ? AnyShapeStyle(RemiTheme.Color.accentText) : AnyShapeStyle(.tertiary))
            .disabled(!canSend)
            .accessibilityLabel("Send")
        }
        .padding(.horizontal, RemiTheme.Spacing.xs)
        .padding(.vertical, RemiTheme.Spacing.xs)
        .background(.background.opacity(0.7), in: .rect(cornerRadius: RemiTheme.Radius.compact))
        .padding(.trailing, cornerResizeTrailingInset)
        .layoutPriority(extras.placement == nil ? 0 : 2)
    }

    @ViewBuilder private var menu: some View {
        Button("Open conversation", systemImage: "arrow.up.forward.app", action: onOpen)
        if let onShowUsage = extras.onShowUsage { RemiShowUsageButton(action: onShowUsage) }
        Divider()
        if !extras.sizeChoices.isEmpty {
            Picker("Size", selection: Binding(get: { size }, set: onSetSize)) {
                ForEach(extras.sizeChoices, id: \.self) { choice in
                    Text(choice.densityTitle).tag(choice)
                }
            }
        }
        Button(
            isPinned ? "Unpin from its place" : "Pin to its place",
            systemImage: isPinned ? "pin.slash" : "pin",
            action: onTogglePin
        )
        if let subagent = session.subagent, let action = subagent.control.action, let control = extras.onSubagentControl {
            Divider()
            Button(RemiSubagentPresentation.title(for: action), systemImage: "arrow.triangle.branch") { control(action) }
                .disabled(!subagent.controlEnabled)
        }
        if let placement = extras.placement {
            Divider()
            Button("Move left", systemImage: "arrow.left") { placement.onMoveBy(CGSize(width: -24, height: 0)) }
            Button("Move right", systemImage: "arrow.right") { placement.onMoveBy(CGSize(width: 24, height: 0)) }
            Button("Move up", systemImage: "arrow.up") { placement.onMoveBy(CGSize(width: 0, height: -24)) }
            Button("Move down", systemImage: "arrow.down") { placement.onMoveBy(CGSize(width: 0, height: 24)) }
            Divider()
            Button("Widen", systemImage: "arrow.right.to.line") { placement.onResizeBy(CGSize(width: 24, height: 0)) }
            Button("Narrow", systemImage: "arrow.left.to.line") { placement.onResizeBy(CGSize(width: -24, height: 0)) }
            Button("Make taller", systemImage: "arrow.down.to.line") { placement.onResizeBy(CGSize(width: 0, height: 24)) }
            Button("Make shorter", systemImage: "arrow.up.to.line") { placement.onResizeBy(CGSize(width: 0, height: -24)) }
        }
    }

    @ViewBuilder private var movementGrip: some View {
        if let placement = extras.placement {
            Image(systemName: "circle.grid.3x3.fill")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 28, height: 28)
                    .background(
                        moveHovered || focusedPlacementControl == .move
                            ? RemiTheme.Color.attention.opacity(0.2)
                            : Color.clear,
                        in: Circle()
                    )
            .contentShape(Rectangle())
            .focusable()
            .focused($focusedPlacementControl, equals: .move)
            .onHover { moveHovered = $0 }
            .accessibilityLabel("Move tile")
            .accessibilityAddTraits(.isButton)
            .accessibilityHint("Drag to move. Use the arrow keys to move by 24 points.")
            .accessibilityAction(named: "Move left") { placement.onMoveBy(CGSize(width: -24, height: 0)) }
            .accessibilityAction(named: "Move right") { placement.onMoveBy(CGSize(width: 24, height: 0)) }
            .accessibilityAction(named: "Move up") { placement.onMoveBy(CGSize(width: 0, height: -24)) }
            .accessibilityAction(named: "Move down") { placement.onMoveBy(CGSize(width: 0, height: 24)) }
            .onKeyPress(.leftArrow) { placement.onMoveBy(CGSize(width: -24, height: 0)); return .handled }
            .onKeyPress(.rightArrow) { placement.onMoveBy(CGSize(width: 24, height: 0)); return .handled }
            .onKeyPress(.upArrow) { placement.onMoveBy(CGSize(width: 0, height: -24)); return .handled }
            .onKeyPress(.downArrow) { placement.onMoveBy(CGSize(width: 0, height: 24)); return .handled }
        }
    }

    @ViewBuilder private func resizeHandle(top: Bool) -> some View {
        if let placement = extras.placement {
            let control: PlacementControl = top ? .resizeTop : .resizeBottom
            BoardResizeCorner(top: top)
                    .stroke(style: StrokeStyle(lineWidth: 1.4, lineCap: .round, lineJoin: .round))
                    .foregroundStyle(needsYou ? RemiTheme.Color.accentText : RemiTheme.Color.hairline)
                    .frame(width: 15, height: 15)
                    .frame(width: 26, height: 26)
                    .background(
                        hoveredResize == control || focusedPlacementControl == control
                            ? RemiTheme.Color.attention.opacity(0.18)
                            : Color.clear,
                        in: Circle()
                    )
            .contentShape(Rectangle())
            .focusable()
            .focused($focusedPlacementControl, equals: control)
            .onHover { hovering in hoveredResize = hovering ? control : nil }
            .accessibilityLabel("Resize tile")
            .accessibilityAddTraits(.isButton)
            .accessibilityHint(top
                ? "Drag up and right to enlarge. Use the arrow keys to resize by 24 points."
                : "Drag down and right to enlarge. Use the arrow keys to resize by 24 points.")
            .accessibilityAction(named: "Narrow") { placement.onResizeBy(CGSize(width: -24, height: 0)) }
            .accessibilityAction(named: "Widen") { placement.onResizeBy(CGSize(width: 24, height: 0)) }
            .accessibilityAction(named: "Make shorter") { placement.onResizeBy(CGSize(width: 0, height: -24)) }
            .accessibilityAction(named: "Make taller") { placement.onResizeBy(CGSize(width: 0, height: 24)) }
            .onKeyPress(.leftArrow) { placement.onResizeBy(CGSize(width: -24, height: 0)); return .handled }
            .onKeyPress(.rightArrow) { placement.onResizeBy(CGSize(width: 24, height: 0)); return .handled }
            .onKeyPress(.upArrow) { placement.onResizeBy(CGSize(width: 0, height: -24)); return .handled }
            .onKeyPress(.downArrow) { placement.onResizeBy(CGSize(width: 0, height: 24)); return .handled }
            .gesture(DragGesture(minimumDistance: 3, coordinateSpace: .global)
                .updating($placementDragging) { _, active, _ in active = true }
                .onChanged {
                if top { placement.onResizeTopRightDrag($0.translation, false) }
                else { placement.onResizeDrag($0.translation, false) }
            }.onEnded {
                if top { placement.onResizeTopRightDrag($0.translation, true) }
                else { placement.onResizeDrag($0.translation, true) }
            })
        }
    }

    @ViewBuilder private func cornerResizeHandle(top: Bool) -> some View {
        if extras.placement == nil, let cornerResize = extras.cornerResize {
            RemiBoardResizeHandle(
                top: top,
                needsYou: needsYou,
                sizeTitle: size.densityTitle,
                widthTitle: cornerResize.widthTitle,
                onDragChanged: cornerResize.onDragChanged,
                onDragEnded: cornerResize.onDragEnded,
                onDragCancelled: cornerResize.onDragCancelled,
                onStep: cornerResize.onStep
            )
        }
    }

    // MARK: look

    static func subtitleText(for session: RemiSessionSummary) -> String {
        [session.machineName, session.project, RemiHarnessDisplay.tileSubtitleName(session.harness),
         session.profileBadge?.rowText]
            .compactMap { $0 }
            .joined(separator: " · ")
    }

    private var subtitle: String {
        Self.subtitleText(for: session)
    }

    private var tileBackground: some ShapeStyle {
        needsYou ? AnyShapeStyle(RemiTheme.Color.attentionWash) : AnyShapeStyle(RemiTheme.Color.surface)
    }

    /// A tile that needs the person breathes in the attention color; with Reduce Motion it is
    /// a steady colored border instead.
    @ViewBuilder private var border: some View {
        let shape = RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
        if needsYou {
            // Not breathing with Increase Contrast either: it is faint for half of the time.
            if reduceMotion || contrast == .increased {
                shape.stroke(RemiTheme.Color.attentionOutline(contrast), lineWidth: 2.5).allowsHitTesting(false)
            } else {
                BreathingBorder().allowsHitTesting(false)
            }
        } else {
            shape.stroke(RemiTheme.Color.hairline, lineWidth: 1).allowsHitTesting(false)
        }
    }

    private var accessibilityLabel: String {
        var parts = [session.name, session.machineName, session.project]
        if let badge = session.profileBadge, badge.rowText != nil { parts.append(badge.accessibilityLabel) }
        if let usage = session.usage { parts.append(usage.accessibilityLabel) }
        if let subagent = session.subagent { parts.append(subagent.accessibilityLabel) }
        if let attention = session.subagentAttention { parts.append(attention.text) }
        if needsYou {
            parts.append(
                session.openQuestionCount > 1 ? "needs you, \(session.openQuestionCount) questions" : "needs you"
            )
        }
        if !size.showsFeed, !needsYou {
            parts.append(latestLine)
        }
        return parts.joined(separator: ", ")
    }

    private func send() {
        guard canSend, let intent = draft.beginSend(draft.text) else { return }
        sendState = RemiBoardTileSendState(isSending: true, sendFailed: sendState.sendFailed)
        Task {
            let sent = await onSend(intent)
            draft.endSend(intent, taken: sent)
            sendState = sent ? RemiBoardTileSendState() : RemiBoardTileSendState(sendFailed: true)
        }
    }
}

/// The tile's long-press menu, with a preview where the platform has one.
private struct TileMenu<Items: View>: ViewModifier {
    let menu: Items
    let preview: (() -> AnyView)?

    func body(content: Content) -> some View {
        #if os(iOS)
        if let preview {
            content.contextMenu { menu } preview: { preview() }
        } else {
            content.contextMenu { menu }
        }
        #else
        content.contextMenu { menu }
        #endif
    }
}

/// A border that slowly swells and fades, for a tile that needs the person.
private struct BreathingBorder: View {
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        // 20 frames a second is smooth enough for a slow swell, and the clock stops while the
        // window is not the active scene.
        TimelineView(.animation(minimumInterval: 1.0 / 20.0, paused: scenePhase != .active)) { timeline in
            let phase = timeline.date.timeIntervalSinceReferenceDate
            let wave = (sin(phase * 2 * .pi / 2.8) + 1) / 2
            RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                .stroke(RemiTheme.Color.attention.opacity(0.45 + 0.55 * wave), lineWidth: 2 + 1.5 * wave)
                .shadow(color: RemiTheme.Color.attention.opacity(0.5 * wave), radius: 6 * wave)
        }
    }
}

public extension RemiBoardTile where Question == EmptyView {
    init(
        session: RemiSessionSummary,
        tileKey: String,
        size: RemiTileSize,
        isPinned: Bool,
        pendingMessageCount: Int = 0,
        entries: [RemiTranscriptEntry] = [],
        draft: SessionDraft,
        focus: FocusState<String?>.Binding,
        onOpen: @escaping () -> Void,
        onSend: @escaping (SessionSendIntent) async -> Bool,
        onSetSize: @escaping (RemiTileSize) -> Void = { _ in },
        onTogglePin: @escaping () -> Void,
        dragPayload: String? = nil,
        extras: RemiBoardTileExtras = RemiBoardTileExtras()
    ) {
        self.init(
            session: session, tileKey: tileKey, size: size, isPinned: isPinned,
            pendingMessageCount: pendingMessageCount, entries: entries, draft: draft, focus: focus,
            onOpen: onOpen, onSend: onSend, onSetSize: onSetSize, onTogglePin: onTogglePin,
            dragPayload: dragPayload, question: nil, extras: extras
        )
    }
}

/// One line of the conversation on a tile: quieter than the full conversation view.
private struct FeedLine: View {
    let entry: RemiTranscriptEntry
    var onPutBack: ((String) -> Void)?

    var body: some View {
        switch entry {
        case .user(_, let text):
            Text(text)
                .font(.callout)
                .lineLimit(3)
                .padding(.horizontal, RemiTheme.Spacing.xs)
                .padding(.vertical, RemiTheme.Spacing.xxs)
                .background(RemiTheme.Color.attentionWash, in: .rect(cornerRadius: RemiTheme.Radius.compact))
                .frame(maxWidth: .infinity, alignment: .trailing)
        case .pending(let id, let text, let state):
            VStack(alignment: .trailing, spacing: RemiTheme.Spacing.xxs) {
                pending(text, state)
                RemiPutBackControl(state: state, onPutBack: onPutBack.map { putBack in { putBack(id) } })
                    .controlSize(.small)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        case .agent(_, let text):
            Text(text)
                .font(.callout)
                .lineLimit(6)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .delegated(_, let text, let attribution):
            // Placed like a sent message, but marked: the delegating agent sent it, not the person.
            VStack(alignment: .trailing, spacing: 2) {
                RemiInputAttributionLabel(attribution: attribution)
                Text(text)
                    .font(.callout)
                    .lineLimit(3)
                    .padding(.horizontal, RemiTheme.Spacing.xs)
                    .padding(.vertical, RemiTheme.Spacing.xxs)
                    .overlay {
                        RoundedRectangle(cornerRadius: RemiTheme.Radius.compact)
                            .stroke(RemiTheme.Color.hairline, lineWidth: 1)
                    }
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(attribution.accessibilityLabel)
            .accessibilityValue(text)
        case .tool(_, let name, let summary):
            HStack(spacing: RemiTheme.Spacing.xxs) {
                Image(systemName: "wrench.and.screwdriver").imageScale(.small)
                Text(name).fontWeight(.semibold)
                Text(summary).lineLimit(1).truncationMode(.middle)
            }
            .font(RemiTheme.Typography.code)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
        case .error(_, let text):
            Label(text, systemImage: "exclamationmark.triangle")
                .font(RemiTheme.Typography.metadata)
                .foregroundStyle(.secondary)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

private extension FeedLine {
    func pending(_ text: String, _ state: RemiOutgoingState) -> some View {
        VStack(alignment: .trailing, spacing: RemiTheme.Spacing.xxs) {
            Text(text).font(.callout).lineLimit(3)
            if state.isStructured {
                Text(state.title).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, RemiTheme.Spacing.xs)
        .padding(.vertical, RemiTheme.Spacing.xxs)
        .overlay {
            RoundedRectangle(cornerRadius: RemiTheme.Radius.compact)
                .stroke(RemiTheme.Color.attention.opacity(0.7), style: StrokeStyle(lineWidth: 1, dash: state.confirmsAcceptance ? [] : [4, 3]))
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint(state.isStructured ? state.guidance : "")
    }
}

private struct RemiBoardResizeHandle: View {
    let top: Bool
    let needsYou: Bool
    let sizeTitle: String
    let widthTitle: String
    let onDragChanged: (CGSize, Bool) -> Bool
    let onDragEnded: (CGSize, Bool) -> Void
    let onDragCancelled: (Bool) -> Void
    let onStep: (Int, Int) -> Void

    @GestureState private var isDragging = false
    @State private var dragDidEnd = false
    @State private var ignoresDrag = false
    @State private var isHovered = false

    var body: some View {
        handle
            .contentShape(Rectangle())
            .focusable()
            .onHover { isHovered = $0 }
            .modifier(RemiBoardPointerHoverEffect())
            .accessibilityLabel("Resize card")
            .accessibilityValue("\(sizeTitle), \(widthTitle)")
            .accessibilityAddTraits(.isButton)
            .accessibilityHint(top
                ? "Drag up to make the card taller and right to widen. Use the left and right arrow keys to change width, and the up and down arrow keys to change height."
                : "Drag down to make the card taller and right to widen. Use the left and right arrow keys to change width, and the up and down arrow keys to change height.")
            .accessibilityAction(named: "Widen") { onStep(1, 0) }
            .accessibilityAction(named: "Narrow") { onStep(-1, 0) }
            .accessibilityAction(named: "Make taller") { onStep(0, 1) }
            .accessibilityAction(named: "Make shorter") { onStep(0, -1) }
            .onKeyPress(.leftArrow) { onStep(-1, 0); return .handled }
            .onKeyPress(.rightArrow) { onStep(1, 0); return .handled }
            .onKeyPress(.upArrow) { onStep(0, -1); return .handled }
            .onKeyPress(.downArrow) { onStep(0, 1); return .handled }
            .highPriorityGesture(dragGesture)
            .onChange(of: isDragging) { wasDragging, dragging in
                guard wasDragging, !dragging else { return }
                if !dragDidEnd && !ignoresDrag { onDragCancelled(top) }
                dragDidEnd = false
                ignoresDrag = false
            }
            .onDisappear {
                if isDragging && !dragDidEnd && !ignoresDrag { onDragCancelled(top) }
            }
    }

    private var handle: some View {
        BoardResizeCorner(top: top)
            .stroke(style: StrokeStyle(lineWidth: 1.4, lineCap: .round, lineJoin: .round))
            .foregroundStyle(needsYou ? RemiTheme.Color.accentText : RemiTheme.Color.hairline)
            .frame(width: 15, height: 15)
            .frame(width: 26, height: 26)
            .background(
                isHovered ? RemiTheme.Color.attention.opacity(0.18) : Color.clear,
                in: Circle()
            )
            .frame(
                width: RemiTheme.Size.minimumTapTarget,
                height: RemiTheme.Size.minimumTapTarget,
                alignment: top ? .topTrailing : .bottomTrailing
            )
    }

    private var dragGesture: some Gesture {
        // The handle moves as this drag changes the card's height.
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
            .updating($isDragging) { _, active, _ in active = true }
            .onChanged {
                guard !ignoresDrag else { return }
                if !onDragChanged($0.translation, top) { ignoresDrag = true }
            }
            .onEnded {
                dragDidEnd = true
                if !ignoresDrag { onDragEnded($0.translation, top) }
                ignoresDrag = false
            }
    }
}

private struct RemiBoardPointerHoverEffect: ViewModifier {
    func body(content: Content) -> some View {
        #if os(iOS)
        // SwiftUI marks frameResize unavailable on iOS, so hoverEffect supplies pointer feedback on iPad.
        content.hoverEffect(.highlight)
        #else
        content
        #endif
    }
}

/// One inset curve echoes the tile border without a persistent button chrome.
private struct BoardResizeCorner: Shape {
    let top: Bool

    func path(in rect: CGRect) -> Path {
        var path = Path()
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x, y: top ? rect.minY + y : rect.maxY - y)
        }
        let inset: CGFloat = 4.5
        let cornerX = 15 - inset
        let bendY = inset + 4
        path.move(to: point(cornerX - 6, inset))
        path.addLine(to: point(cornerX - 4, inset))
        path.addQuadCurve(to: point(cornerX, bendY), control: point(cornerX, inset))
        path.addLine(to: point(cornerX, bendY + 4))
        return path
    }
}

/// The tile's height: fixed, a minimum when the content (a question) may need more, or none
/// for a compact row.
private struct BoardTileSizing: ViewModifier {
    let placement: RemiBoardTilePlacement?
    let height: CGFloat?
    let growsToContent: Bool

    func body(content: Content) -> some View {
        if let placement {
            content.frame(width: placement.size.width, height: placement.size.height, alignment: .topLeading)
        } else {
            content
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .modifier(TileHeight(height: height, growsToContent: growsToContent))
        }
    }
}

private struct TileHeight: ViewModifier {
    let height: CGFloat?
    let growsToContent: Bool

    func body(content: Content) -> some View {
        if let height {
            if growsToContent {
                content.frame(minHeight: height)
            } else {
                content.frame(height: height)
            }
        } else {
            content
        }
    }
}

/// What a long press on a tile previews: the session and the latest of its conversation.
public struct RemiBoardPreview: View {
    private let session: RemiSessionSummary
    private let entries: [RemiTranscriptEntry]

    public init(session: RemiSessionSummary, entries: [RemiTranscriptEntry]) {
        self.session = session
        self.entries = entries
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
            VStack(alignment: .leading, spacing: 1) {
                Text(session.name).font(.headline).lineLimit(1)
                Text([session.machineName, session.project].joined(separator: " · "))
                    .font(RemiTheme.Typography.metadata)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Divider()
            if entries.isEmpty {
                Text(RemiDisplayText.escape(session.lastMessage ?? "Nothing said yet."))
                    .font(.callout)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(entries.suffix(12)) { entry in FeedLine(entry: entry.escapedForDisplay) }
            }
        }
        .padding(RemiTheme.Spacing.m)
        .frame(maxWidth: 340, alignment: .topLeading)
    }
}
