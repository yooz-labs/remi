import Foundation
import RemiKit
import SwiftUI
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

private extension EnvironmentValues {
    @Entry var remiPersonalMedia: PlacedChatMediaStrip? = nil
}

public struct RemiTranscriptEntryView: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var locallyExpanded = false
    private let messageExpansion: Binding<Bool>?
    private let copyPayload: String?
    private let dismissOutgoing: ((String) -> Void)?
    private let putBackOutgoing: ((String) -> Void)?
    private let entry: RemiTranscriptEntry
    private let isSearchMatch: Bool
    private let isSelectedSearchMatch: Bool

    public init(
        entry: RemiTranscriptEntry,
        copyText: String? = nil,
        onDismissOutgoing: ((String) -> Void)? = nil,
        onPutBackOutgoing: ((String) -> Void)? = nil,
        isSearchMatch: Bool = false,
        isSelectedSearchMatch: Bool = false,
        messageExpansion: Binding<Bool>? = nil
    ) {
        self.entry = entry
        self.copyPayload = copyText
        self.dismissOutgoing = onDismissOutgoing
        self.putBackOutgoing = onPutBackOutgoing
        self.isSearchMatch = isSearchMatch
        self.isSelectedSearchMatch = isSelectedSearchMatch
        self.messageExpansion = messageExpansion
    }

    private var expansion: Binding<Bool> { messageExpansion ?? $locallyExpanded }

    public var body: some View {
        Group {
            switch entry {
            case .user(let id, let text):
                TranscriptMessage(entryID: id, text: text, role: .user, isExpanded: expansion, forceExpanded: isSearchMatch)
            case .pending(let id, let text, let state):
                VStack(alignment: .trailing, spacing: RemiTheme.Spacing.xs) {
                    TranscriptMessage(entryID: id, text: text, role: .user, isExpanded: expansion,
                        forceExpanded: isSearchMatch, pending: state)
                    RemiPutBackControl(state: state, onPutBack: putBackOutgoing.map { putBack in { putBack(id) } })
                    outcomeActionsLayout {
                        Button("Copy message", systemImage: "doc.on.doc") { copy(copyPayload ?? text) }
                        if let dismissOutgoing {
                            Button("Dismiss outcome", systemImage: "xmark") { dismissOutgoing(id) }
                                .accessibilityHint("Removes this local outcome. Does not cancel or resend input.")
                        }
                    }
                    .buttonStyle(.bordered)
                    .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                    Text(RemiOutgoingState.retentionNotice)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            case .agent(_, let text):
                TranscriptMessage(text: text, role: .agent, isExpanded: expansion, forceExpanded: isSearchMatch)
            case .delegated(_, let text, let attribution):
                TranscriptMessage(text: text, role: .user, isExpanded: expansion,
                    forceExpanded: isSearchMatch, attribution: attribution)
            case .tool(_, let name, let summary): TranscriptToolEntry(name: name, summary: summary)
            case .error(_, let text): TranscriptErrorEntry(text: text)
            }
        }
        .padding(isSearchMatch ? RemiTheme.Spacing.xxs : 0)
        .background(
            isSearchMatch ? Color.accentColor.opacity(isSelectedSearchMatch ? 0.14 : 0.07) : .clear,
            in: .rect(cornerRadius: RemiTheme.Radius.control)
        )
        .overlay {
            RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                .stroke(isSelectedSearchMatch ? Color.accentColor.opacity(0.8) : .clear, lineWidth: 2)
                .allowsHitTesting(false)
        }
        .accessibilityValue(isSelectedSearchMatch ? "Selected search result" : "")
    }
    private var outcomeActionsLayout: AnyLayout {
        if dynamicTypeSize.isAccessibilitySize {
            AnyLayout(VStackLayout(alignment: .trailing))
        } else {
            AnyLayout(HStackLayout())
        }
    }

    private func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #elseif os(iOS)
        UIPasteboard.general.string = text
        #endif
    }

}

/// The delivery state of a not-yet-confirmed message, for VoiceOver. The label already says
/// "not confirmed yet", so the value is only the state. A confirmed bubble gets no value.
private struct PendingDeliveryValue: ViewModifier {
    let pending: RemiOutgoingState?

    @ViewBuilder
    func body(content: Content) -> some View {
        if let pending {
            content.accessibilityValue(pending.title)
        } else {
            content
        }
    }
}

private struct TranscriptMessage: View {
    enum Role { case user, agent }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Binding var isExpanded: Bool
    @Environment(\.remiChatMedia) private var media
    @Environment(\.remiPersonalMedia) private var personalMedia
    let entryID: String?
    let text: String
    let role: Role
    /// A search match is never hidden inside a collapsed message.
    let forceExpanded: Bool
    /// Set for a message you sent that the conversation does not show yet.
    let pending: RemiOutgoingState?
    /// Set for a row the delegating agent sent (M2): labeled, and never read as "Your message".
    let attribution: RemiInputAttribution?
    private let collapse: RemiMessageCollapse

    init(
        entryID: String? = nil, text: String, role: Role, isExpanded: Binding<Bool>, forceExpanded: Bool = false,
        pending: RemiOutgoingState? = nil, attribution: RemiInputAttribution? = nil
    ) {
        self.entryID = entryID
        self.text = text
        self.role = role
        _isExpanded = isExpanded
        self.forceExpanded = forceExpanded
        self.pending = pending
        self.attribution = attribution
        collapse = RemiMessageCollapse(text: text)
    }

    private var showsFullText: Bool { isExpanded || forceExpanded || !collapse.isCollapsible }
    private var showUnconfirmedSurface: Bool { pending.map { !$0.confirmsAcceptance } ?? false }
    private var ownImage: OwnSentImageState? {
        guard role == .user, attribution == nil, personalMedia == nil,
              let media, let entryID
        else { return nil }
        return media.ownImage(entryID)
    }
    private var showsTextBubble: Bool { !(ownImage?.isImageOnly == true) }

    var body: some View {
        VStack(alignment: role == .user ? .trailing : .leading, spacing: RemiTheme.Spacing.xs) {
            if role == .agent {
                Label("Agent", systemImage: "sparkles")
                    .font(RemiTheme.Typography.eyebrow)
                    .foregroundStyle(.secondary)
            }
            if let attribution {
                RemiInputAttributionLabel(attribution: attribution)
            }
            if let media, let personalMedia {
                RemiChatMediaStrip(strip: personalMedia, context: media)
            } else if let media, let ownImage {
                RemiOwnImageStrip(state: ownImage, context: media)
            }
            if showsTextBubble {
                messageText
                    .font(.body)
                    .textSelection(.enabled)
                    .padding(.horizontal, role == .user ? RemiTheme.Spacing.s : 0)
                    .padding(.vertical, role == .user ? RemiTheme.Spacing.xs : 0)
                    .background(
                        role == .user ? AnyShapeStyle(RemiTheme.Color.attentionWash) : AnyShapeStyle(.clear),
                        in: .rect(cornerRadius: RemiTheme.Radius.control)
                    )
                    .overlay {
                        if role == .user {
                            RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                                .stroke(
                                    RemiTheme.Color.attention.opacity(showUnconfirmedSurface ? 0.7 : 0.28),
                                    style: StrokeStyle(lineWidth: 1, dash: showUnconfirmedSurface ? [4, 3] : [])
                                )
                                .allowsHitTesting(false)
                        }
                    }
                    .background {
                        if showUnconfirmedSurface {
                            HatchPattern()
                                .stroke(RemiTheme.Color.attention.opacity(0.18), lineWidth: 1)
                                .clipShape(.rect(cornerRadius: RemiTheme.Radius.control))
                                .allowsHitTesting(false)
                        }
                    }
                    .foregroundStyle(.primary)
                    .frame(
                        maxWidth: dynamicTypeSize.isAccessibilitySize ? .infinity : messageMaximumWidth,
                        alignment: role == .user ? .trailing : .leading
                    )
            }
            if let pending {
                Text(pending.title)
                    .font(.caption.weight(.semibold))
                Text(pending.guidance)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if showsTextBubble, collapse.isCollapsible, !forceExpanded {
                expandButton
            }
        }
        .frame(maxWidth: .infinity, alignment: role == .user ? .trailing : .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(accessibilityText)
        .modifier(PendingDeliveryValue(pending: pending))
    }

    private var accessibilityText: String {
        if let attribution { return attribution.accessibilityLabel }
        guard role == .user else { return "Agent response" }
        return pending == nil ? "Your message" : "Your message, not confirmed yet"
    }

    private var messageText: some View {
        let source = showsFullText ? text : collapse.preview + "…"
        let chunks = RemiTranscriptMarkup.chunks(for: source, accessibilitySize: dynamicTypeSize.isAccessibilitySize)
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(chunks.enumerated(), id: \.offset) { index, chunk in
                // The stack already starts a new line between views.
                let line = index < chunks.count - 1 && chunk.characters.last?.isNewline == true
                    ? AttributedString(chunk[..<chunk.characters.index(before: chunk.endIndex)]) : chunk
                Text(line.characters.isEmpty ? AttributedString("\u{200B}") : line)
            }
        }
    }

    private var expandButton: some View {
        Button {
            isExpanded.toggle()
        } label: {
            Text(isExpanded ? "Show less" : "Show more (\(collapse.hiddenCharacterCount.formatted()) more characters)")
                .font(.subheadline.weight(.semibold))
                .frame(minHeight: RemiTheme.Size.minimumTapTarget)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .foregroundStyle(.secondary)
        .accessibilityHint(isExpanded ? "Collapses this long message" : "Shows the whole message")
    }

    private var messageMaximumWidth: CGFloat { role == .user ? 560 : 720 }
}

private struct TranscriptToolEntry: View {
    @State private var isExpanded = false
    let name: String
    let summary: String

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            ScrollView {
                Text(summary)
                    .font(RemiTheme.Typography.code)
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, RemiTheme.Spacing.xs)
            }
            .frame(maxHeight: 260)
        } label: {
            HStack(spacing: RemiTheme.Spacing.xs) {
                Image(systemName: "wrench.and.screwdriver").foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    Text(name).font(.subheadline.weight(.semibold))
                    Text("Tool activity").font(RemiTheme.Typography.metadata).foregroundStyle(.secondary)
                }
            }
        }
        .padding(RemiTheme.Spacing.s)
        .background(RemiTheme.Color.surface, in: .rect(cornerRadius: RemiTheme.Radius.control))
        .accessibilityHint(isExpanded ? "Collapses tool details" : "Expands tool details")
    }
}

private struct TranscriptErrorEntry: View {
    let text: String

    var body: some View {
        Label {
            Text(text)
                .foregroundStyle(.primary)
                .textSelection(.enabled)
        } icon: {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.red)
        }
        .font(.subheadline)
        .padding(RemiTheme.Spacing.s)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.red.opacity(0.08), in: .rect(cornerRadius: RemiTheme.Radius.control))
        .overlay {
            RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                .stroke(Color.red.opacity(0.22), lineWidth: 1)
                .allowsHitTesting(false)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Error: \(text)")
    }
}

/// The collapsed or expanded header of a run of tool calls (#1647). The screen owns
/// `isExpanded`, so it survives the lazy list recycling rows, and shows the group's
/// entries under the header when it is open.
public struct RemiToolGroupHeader: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let group: RemiToolGroup
    private let isExpanded: Bool
    private let action: () -> Void

    public init(group: RemiToolGroup, isExpanded: Bool, action: @escaping () -> Void) {
        self.group = group
        self.isExpanded = isExpanded
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: RemiTheme.Spacing.xs) {
                Image(systemName: "wrench.and.screwdriver")
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: RemiTheme.Spacing.xxxs) {
                    Text(group.title).font(.subheadline.weight(.semibold))
                    Text(group.subtitle)
                        .font(RemiTheme.Typography.metadata)
                        .foregroundStyle(.secondary)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                        .truncationMode(.tail)
                }
                Spacer(minLength: RemiTheme.Spacing.xs)
                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    .flipsForRightToLeftLayoutDirection(true)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: RemiTheme.Size.minimumTapTarget)
            .padding(.horizontal, RemiTheme.Spacing.s)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RemiTheme.Color.surface, in: .rect(cornerRadius: RemiTheme.Radius.control))
            .contentShape(.rect(cornerRadius: RemiTheme.Radius.control))
        }
        .buttonStyle(.plain)
        .accessibilityLabel(RemiTranscriptGrouping.accessibilityLabel(count: group.count, isExpanded: isExpanded))
        .accessibilityValue(group.subtitle)
        .accessibilityHint(RemiTranscriptGrouping.accessibilityHint(isExpanded: isExpanded))
    }
}

/// The transcript rows for both apps: entries, and each tool run as a header that opens
/// in place. `expandedEntryIDs` (the entry ids of the groups the person opened) lives in the screen so it survives new entries and the
/// lazy list recycling rows. `entry` builds one entry's row, with the screen's own
/// identity, search highlight and context menu.
public struct RemiTranscriptRowsView<EntryContent: View>: View {
    private let rows: [RemiTranscriptRow]
    private let displayRows: [RemiTranscriptDisplayRow]?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.remiChatMedia) private var media
    @Binding private var expandedEntryIDs: Set<String>
    private let entry: (RemiTranscriptEntry) -> EntryContent

    public init(
        rows: [RemiTranscriptRow],
        displayRows: [RemiTranscriptDisplayRow]? = nil,
        expandedEntryIDs: Binding<Set<String>>,
        @ViewBuilder entry: @escaping (RemiTranscriptEntry) -> EntryContent
    ) {
        self.rows = displayRows == nil ? rows : []
        self.displayRows = displayRows
        _expandedEntryIDs = expandedEntryIDs
        self.entry = entry
    }

    public init(
        displayRows: [RemiTranscriptDisplayRow],
        expandedEntryIDs: Binding<Set<String>>,
        @ViewBuilder entry: @escaping (RemiTranscriptEntry) -> EntryContent
    ) {
        self.init(rows: [], displayRows: displayRows, expandedEntryIDs: expandedEntryIDs, entry: entry)
    }

    public var body: some View {
        let displayed = displayRows ?? RemiTranscriptGrouping.displayRows(for: rows, expanded: expandedEntryIDs)
        let placed = media.map { place($0, rows: displayed) } ?? .empty

        if let media {
            if placed.olderAnchor == .beforeAll { RemiChatMediaOlder(context: media) }
            ForEach(placed.beforeAll) { RemiChatMediaStrip(strip: $0, context: media) }
        }
        ForEach(displayed.enumerated(), id: \.element.id) { index, row in
            VStack(alignment: .leading, spacing: 0) {
                if let media, placed.olderAnchor == .userEntry(row.id) {
                    RemiChatMediaOlder(context: media)
                }
                render(row)
                    .environment(\.remiPersonalMedia, placed.byUserEntryUUID[row.id].map {
                        PlacedChatMediaStrip(id: row.id, align: .end, items: $0)
                    })
                if let media {
                    if placed.olderAnchor == .afterRow(index) {
                        RemiChatMediaOlder(context: media)
                    }
                    ForEach(placed.afterRow[index] ?? []) { RemiChatMediaStrip(strip: $0, context: media) }
                }
            }
            .id(row.id)
        }
    }

    @ViewBuilder
    private func render(_ row: RemiTranscriptDisplayRow) -> some View {
        switch row {
        case .entry(let transcriptEntry):
            entry(transcriptEntry)
        case .groupHeader(let group, let isExpanded):
            RemiToolGroupHeader(group: group, isExpanded: isExpanded) {
                let toggle = { expandedEntryIDs = RemiTranscriptGrouping.toggled(group, in: expandedEntryIDs) }
                if reduceMotion { toggle() } else { withAnimation(RemiTheme.Motion.standard, toggle) }
            }
        case .groupMember(let grouped):
            entry(grouped).padding(.leading, RemiTheme.Spacing.m)
        }
    }

    private func place(_ media: RemiChatMediaContext, rows: [RemiTranscriptDisplayRow]) -> PlacedChatMedia {
        guard let snapshot = media.snapshot, !snapshot.items.isEmpty || snapshot.hasMore else { return .empty }
        return media.store.placeChatMedia(machineID: media.key.machineID, sessionID: media.key.sessionID,
                                          rows: placementRows(media, rows: rows, snapshot: snapshot))
    }

    private func placementRows(_ media: RemiChatMediaContext, rows: [RemiTranscriptDisplayRow],
                               snapshot: SessionChatMediaSnapshot) -> [ChatMediaPlacementRow] {
        let placements = rows.map { row in
            switch row {
            case .entry(.pending):
                return ChatMediaPlacementRow(entryUUIDs: [])
            case .entry(.user(let id, _)):
                if media.ownImage(id) != nil { return ChatMediaPlacementRow(entryUUIDs: []) }
                return ChatMediaPlacementRow(entryUUIDs: [id], userEntryUUID: id)
            case .entry, .groupMember:
                return ChatMediaPlacementRow(entryUUIDs: [row.id])
            case .groupHeader(let group, let expanded):
                return ChatMediaPlacementRow(entryUUIDs: expanded ? [] : group.entries.map(\.id))
            }
        }
        let times = RemiTranscriptMediaTimes.load(rows: placements, snapshot: snapshot) {
            media.store.transcriptsBySession[media.key]?.entries.reduce(into: [Data: Date]()) { times, entry in
                times[Data(entry.entryUuid.utf8)] = RemiTranscriptMediaTimes.parse(entry.timestamp)
            } ?? [:]
        }
        guard !times.isEmpty else { return placements }
        return placements.map { row in
            guard let id = row.entryUUIDs.last, let time = times[Data(id.utf8)] else { return row }
            let conversation = media.store.chatMediaConversationID(
                machineID: media.key.machineID, sessionID: media.key.sessionID, entryUUID: id)
            return ChatMediaPlacementRow(entryUUIDs: row.entryUUIDs, userEntryUUID: row.userEntryUUID,
                                         timestamp: time, conversationID: conversation)
        }
    }
}

enum RemiTranscriptMediaTimes {
    private static let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
    private static let plain = Date.ISO8601FormatStyle()

    static func parse(_ timestamp: String) -> Date? {
        (try? fractional.parse(timestamp)) ?? (try? plain.parse(timestamp))
    }

    static func load(rows: [ChatMediaPlacementRow], snapshot: SessionChatMediaSnapshot,
                     _ timestamps: () -> [Data: Date]) -> [Data: Date] {
        guard !snapshot.requireVisibleEntry else { return [:] }
        let anchors = snapshot.items.compactMap { state in
            state.anchorSettled ? state.item.afterEntryUuid : nil
        }
        guard !anchors.isEmpty else { return [:] }
        let rendered = Set(rows.flatMap(\.entryUUIDs).map { Data($0.utf8) })
        guard anchors.contains(where: { !rendered.contains(Data($0.utf8)) }) else { return [:] }
        return timestamps()
    }
}

/// Diagonal hatching that fills whatever shape it is drawn in.
private struct HatchPattern: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        let step: CGFloat = 7
        var x = -rect.height
        while x < rect.width {
            path.move(to: CGPoint(x: x, y: rect.height))
            path.addLine(to: CGPoint(x: x + rect.height, y: 0))
            x += step
        }
        return path
    }
}
