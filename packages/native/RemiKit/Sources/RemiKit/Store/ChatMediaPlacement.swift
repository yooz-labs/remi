import Foundation

/// Safe diagnostic sink for chat media (ADR 0054 section 8).
/// Only outcomes and byte counts ever enter a log line: never a ref, path, file name, digest,
/// session identifier or image byte.
public typealias ChatMediaLogSink = @Sendable (String) -> Void

/// Per-image fetch state: nothing (`idle`), in progress (`loading`), or a refusal.
/// Showability is determined by preview availability in `NSCache`, on disk, or via fetch.
public enum ChatMediaPhase: String, Sendable, Equatable {
    case idle
    case loading
    case gone
    case unsupported
    case tooLarge = "too_large"
    case failed

    public var isFinalRefusal: Bool {
        switch self {
        case .gone, .unsupported, .tooLarge: true
        default: false
        }
    }
}

/// Immutable per-image state exposed by the store.
public struct ChatMediaItemState: Sendable, Equatable, Identifiable {
    public var id: String { ref }
    public let ref: String
    public let item: ChatMediaItem
    public let phase: ChatMediaPhase
    /// Accepted width once ready; announced width (or 0) before.
    public let width: Int
    /// Accepted height once ready; announced height (or 0) before.
    public let height: Int
    /// Accepted media type once ready; announced type before.
    public let mediaType: ChatMediaType
    /// Monotonic uptime (`ProcessInfo.processInfo.systemUptime`) when loading started.
    public let loadingSince: TimeInterval?
    /// True only after a matching `transcript_load_complete` and the load's final media frame have both arrived.
    public let anchorSettled: Bool

    public init(
        ref: String,
        item: ChatMediaItem,
        phase: ChatMediaPhase,
        width: Int,
        height: Int,
        mediaType: ChatMediaType,
        loadingSince: TimeInterval? = nil,
        anchorSettled: Bool = false
    ) {
        self.ref = ref
        self.item = item
        self.phase = phase
        self.width = width
        self.height = height
        self.mediaType = mediaType
        self.loadingSince = loadingSince
        self.anchorSettled = anchorSettled
    }
}

/// Immutable per-session chat media snapshot exposed by the store.
public struct SessionChatMediaSnapshot: Sendable, Equatable {
    public let presentationID: UUID?
    public let sessionId: String
    /// Images in history order (oldest first, newest last).
    public let items: [ChatMediaItemState]
    /// True when either an open beginning or a mid-history gap can still be paged.
    public let hasMore: Bool
    /// True when there are older images before the first item in `items` (open beginning).
    public let hasOlderAtStart: Bool
    /// Non-nil when a live burst left a mid-history gap before this ref.
    public let gapBeforeRef: String?
    public let loadingMore: Bool
    public let moreError: Bool
    /// True after Clear Messages until the next complete load or a new conversation.
    public let requireVisibleEntry: Bool

    public init(
        sessionId: String,
        items: [ChatMediaItemState],
        hasMore: Bool,
        hasOlderAtStart: Bool? = nil,
        gapBeforeRef: String? = nil,
        loadingMore: Bool = false,
        moreError: Bool = false,
        requireVisibleEntry: Bool = false,
        presentationID: UUID? = nil
    ) {
        self.presentationID = presentationID
        self.sessionId = sessionId
        self.items = items
        self.hasMore = hasMore
        self.hasOlderAtStart = hasOlderAtStart ?? (hasMore && gapBeforeRef == nil)
        self.gapBeforeRef = gapBeforeRef
        self.loadingMore = loadingMore
        self.moreError = moreError
        self.requireVisibleEntry = requireVisibleEntry
    }
}

/// One grouped row in the chat message list for pure media placement.
public struct ChatMediaPlacementRow: Sendable, Equatable {
    /// All transcript entry UUIDs represented by this row (one for a message, many for a folded tool group).
    public let entryUUIDs: [String]
    /// Set only when this row is a rendered human user message with that entryUuid.
    public let userEntryUUID: String?
    /// Timestamp of the row (or of the last message in a folded tool group).
    public let timestamp: Date?
    /// Conversation (`harnessSessionId`) that owns this transcript row, for time-fallback isolation.
    public let conversationID: String?

    public init(
        entryUUIDs: [String],
        userEntryUUID: String? = nil,
        timestamp: Date? = nil,
        conversationID: String? = nil
    ) {
        self.entryUUIDs = entryUUIDs
        self.userEntryUUID = userEntryUUID
        self.timestamp = timestamp
        self.conversationID = conversationID
    }
}

public enum ChatMediaStripAlignment: String, Sendable, Equatable {
    case start
    case end
}

public struct PlacedChatMediaStrip: Sendable, Equatable, Identifiable {
    public let id: String
    public let align: ChatMediaStripAlignment
    public let items: [ChatMediaItemState]

    public init(id: String, align: ChatMediaStripAlignment, items: [ChatMediaItemState]) {
        self.id = id
        self.align = align
        self.items = items
    }
}

public enum ChatMediaOlderAnchor: Sendable, Equatable {
    case beforeAll
    case userEntry(String)
    case afterRow(Int)
}

public struct PlacedChatMedia: Sendable, Equatable {
    /// Person's own images matched strictly by `entryUuid` to a rendered user message, never by text.
    public let byUserEntryUUID: [String: [ChatMediaItemState]]
    /// Image strips anchored after a grouped chat row index (agent/tool, or text-less person).
    public let afterRow: [Int: [PlacedChatMediaStrip]]
    /// Image strips that belong before the first rendered chat row.
    public let beforeAll: [PlacedChatMediaStrip]
    /// Where "Show older images" stands when `sessionMedia.hasMore` is true.
    public let olderAnchor: ChatMediaOlderAnchor?

    public static let empty = PlacedChatMedia(
        byUserEntryUUID: [:],
        afterRow: [:],
        beforeAll: [],
        olderAnchor: nil
    )
}

/// Pure placement of chat history images (ADR 0054, web rules E) against grouped chat rows.
public enum ChatMediaPlacement {
    public static func place(
        rows: [ChatMediaPlacementRow],
        sessionMedia: SessionChatMediaSnapshot?,
        currentConversationID: String? = nil
    ) -> PlacedChatMedia {
        guard let sessionMedia, !sessionMedia.items.isEmpty || sessionMedia.hasMore else {
            return .empty
        }

        var userEntries: Set<Data> = []
        var entryToRow: [Data: Int] = [:]
        for (index, row) in rows.enumerated() {
            for uuid in row.entryUUIDs where !uuid.isEmpty {
                entryToRow[Data(uuid.utf8)] = index
            }
            if let userUUID = row.userEntryUUID, !userUUID.isEmpty {
                userEntries.insert(Data(userUUID.utf8))
                entryToRow[Data(userUUID.utf8)] = index
            }
        }

        var byUserEntryUUID: [String: [ChatMediaItemState]] = [:]
        var afterRow: [Int: [PlacedChatMediaStrip]] = [:]
        var beforeAll: [PlacedChatMediaStrip] = []
        var oldestAnchor: ChatMediaOlderAnchor?

        func appendStrip(_ target: inout [PlacedChatMediaStrip], align: ChatMediaStripAlignment, view: ChatMediaItemState) {
            if let last = target.last, last.align == align {
                target[target.count - 1] = PlacedChatMediaStrip(
                    id: last.id,
                    align: last.align,
                    items: last.items + [view]
                )
            } else {
                target.append(PlacedChatMediaStrip(id: view.ref, align: align, items: [view]))
            }
        }

        for view in sessionMedia.items {
            let item = view.item
            let entryKey = Data(item.entryUuid.utf8)

            // 1. A person's own image goes into their message strictly by entryUuid, never by text.
            if item.origin == .person, userEntries.contains(entryKey) {
                byUserEntryUUID[item.entryUuid, default: []].append(view)
                if oldestAnchor == nil { oldestAnchor = .userEntry(item.entryUuid) }
                continue
            }

            let align: ChatMediaStripAlignment = item.origin == .person ? .end : .start

            // 2. An agent image whose own entry is visible stands under that entry.
            if item.origin == .agent, let target = entryToRow[entryKey] {
                var strips = afterRow[target] ?? []
                appendStrip(&strips, align: align, view: view)
                afterRow[target] = strips
                if oldestAnchor == nil { oldestAnchor = .afterRow(target) }
                continue
            }

            // 3. Omitted `afterEntryUuid` means before the first entry, unless Clear Messages is active.
            guard let afterEntryUuid = item.afterEntryUuid else {
                if sessionMedia.requireVisibleEntry { continue }
                appendStrip(&beforeAll, align: align, view: view)
                if oldestAnchor == nil { oldestAnchor = .beforeAll }
                continue
            }

            // 4. Named `afterEntryUuid` present in the rendered list (including folded tool groups).
            if let target = entryToRow[Data(afterEntryUuid.utf8)] {
                var strips = afterRow[target] ?? []
                appendStrip(&strips, align: align, view: view)
                afterRow[target] = strips
                if oldestAnchor == nil { oldestAnchor = .afterRow(target) }
                continue
            }

            // 5. After Clear Messages, show an image only if its entry is in the list (no time fallback).
            if sessionMedia.requireVisibleEntry {
                continue
            }

            // 6. Unresolved `afterEntryUuid` stays pending until both transcript load and final media frame finish.
            if !view.anchorSettled {
                continue
            }

            // 7. After a complete load without that entry, fall back under the latest entry before it in time
            // ONLY when that entry belongs to the same conversation.
            guard let currentConversationID, !currentConversationID.isEmpty, !rows.isEmpty,
                  let itemTime = WireTimestamp.date(from: item.at)
            else { continue }

            var best: Int?
            for (index, row) in rows.enumerated() {
                guard let rowConv = row.conversationID, WireGuards.same(rowConv, currentConversationID),
                      let rowTime = row.timestamp, rowTime <= itemTime
                else { continue }
                best = index
            }
            if let best {
                var strips = afterRow[best] ?? []
                appendStrip(&strips, align: align, view: view)
                afterRow[best] = strips
                if oldestAnchor == nil { oldestAnchor = .afterRow(best) }
            }
        }

        let resolvedOlderAnchor: ChatMediaOlderAnchor?
        if sessionMedia.hasMore {
            resolvedOlderAnchor = oldestAnchor ?? (sessionMedia.requireVisibleEntry ? nil : .beforeAll)
        } else {
            resolvedOlderAnchor = nil
        }

        return PlacedChatMedia(
            byUserEntryUUID: byUserEntryUUID,
            afterRow: afterRow,
            beforeAll: beforeAll,
            olderAnchor: resolvedOlderAnchor
        )
    }
}
