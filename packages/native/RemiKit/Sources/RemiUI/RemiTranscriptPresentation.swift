import Observation
import RemiKit

/// A snapshot of the inputs SwiftUI observes. Capture the revision because the
/// store publishes further mutations on the same transcript reference.
public struct RemiTranscriptInput: Equatable {
    public let conversationID: String
    public let source: RemiOrderedTranscript?
    public let revision: UInt64
    public let pending: [RemiTranscriptEntry]

    public init(conversationID: String, source: RemiOrderedTranscript?, pending: [RemiTranscriptEntry]) {
        self.conversationID = conversationID
        self.source = source
        revision = source?.revision ?? 0
        self.pending = pending
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.conversationID == rhs.conversationID && lhs.source === rhs.source
            && lhs.revision == rhs.revision && lhs.pending == rhs.pending
    }
}

/// Derived transcript state. Recorded mutations map only their new messages.
/// A different source or a gap in its journal requires a new snapshot.
@MainActor
@Observable
public final class RemiTranscriptPresentation {
    public private(set) var entries: [RemiTranscriptEntry] = []
    public private(set) var rows: [RemiTranscriptRow] = []

    @ObservationIgnored private weak var source: RemiOrderedTranscript?
    @ObservationIgnored private var sourceIdentity: ObjectIdentifier?
    @ObservationIgnored private var revision: UInt64?
    @ObservationIgnored private var pendingCount = 0
    @ObservationIgnored private var pins: Set<String> = []
    @ObservationIgnored private var rowStarts: [Int] = []
    private var rowVersion: UInt64 = 0

    private struct DisplayCache {
        let version: UInt64
        let expanded: Set<String>
        let rows: [RemiTranscriptDisplayRow]
        let ids: [String]
    }

    @ObservationIgnored private var displayCache: DisplayCache?

    public init() {}

    public func synchronize(
        source nextSource: RemiOrderedTranscript?,
        pending nextPending: [RemiTranscriptEntry] = [],
        pinnedEntryIDs nextPins: Set<String> = []
    ) {
        let nextIdentity = nextSource.map(ObjectIdentifier.init)
        var rebuild = sourceIdentity != nextIdentity || source !== nextSource || revision == nil
        let confirmedCount = entries.count - pendingCount
        let pendingChanged = !entries.suffix(pendingCount).elementsEqual(nextPending)
        let pinsChanged = pins != nextPins
        var changedAt: Int?

        if !rebuild, let nextSource, let revision, revision != nextSource.revision {
            if let mutations = nextSource.mutations(after: revision) {
                if pendingCount > 0 { entries.removeLast(pendingCount) }
                for mutation in mutations {
                    guard apply(mutation, changedAt: &changedAt) else {
                        rebuild = true
                        break
                    }
                }
                entries.append(contentsOf: nextPending)
            } else {
                rebuild = true
            }
        } else if !rebuild, pendingChanged {
            if pendingCount > 0 { entries.removeLast(pendingCount) }
            entries.append(contentsOf: nextPending)
        }

        if rebuild {
            entries = nextSource?.compactMap(RemiTranscriptEntry.init(transcript:)) ?? []
            entries.append(contentsOf: nextPending)
        }
        source = nextSource
        sourceIdentity = nextIdentity
        revision = nextSource?.revision ?? 0
        pendingCount = nextPending.count
        pins = nextPins

        if pendingChanged { changedAt = min(changedAt ?? confirmedCount, confirmedCount) }
        if rebuild || pinsChanged {
            rebuildRows(fromRow: 0, entryIndex: 0)
        } else if let changedAt {
            rebuildRows(around: changedAt)
        }
    }

    public func displayRows(expanded expandedEntryIDs: Set<String>) -> [RemiTranscriptDisplayRow] {
        display(expanded: expandedEntryIDs).rows
    }

    public func displayRowIDs(expanded expandedEntryIDs: Set<String>) -> [String] {
        display(expanded: expandedEntryIDs).ids
    }

    private func display(expanded expandedEntryIDs: Set<String>) -> DisplayCache {
        let version = rowVersion
        if let displayCache, displayCache.version == version, displayCache.expanded == expandedEntryIDs {
            return displayCache
        }
        let displayed = RemiTranscriptGrouping.displayRows(for: rows, expanded: expandedEntryIDs)
        let cache = DisplayCache(version: version, expanded: expandedEntryIDs, rows: displayed, ids: displayed.map(\.id))
        displayCache = cache
        return cache
    }

    private func apply(_ mutation: RemiOrderedTranscript.Mutation, changedAt: inout Int?) -> Bool {
        let mapped = RemiTranscriptEntry(transcript: mutation.message)
        let id = mutation.message.entryUuid
        let index: Int

        switch mutation.kind {
        case .append:
            index = entries.count
            if let mapped { entries.append(mapped) } else { return true }
        case .replaceAtEnd(let wasTail):
            let oldIndex = mappedIndex(for: id, wasTail: wasTail)
            if mapped == nil, oldIndex == nil { return true }
            index = oldIndex ?? entries.count
            if let oldIndex { entries.remove(at: oldIndex) }
            if let mapped { entries.append(mapped) }
        case .replaceInPlace(let wasTail):
            if let oldIndex = mappedIndex(for: id, wasTail: wasTail) {
                index = oldIndex
                if let mapped { entries[oldIndex] = mapped } else { entries.remove(at: oldIndex) }
            } else {
                guard let mapped else { return true }
                // A newly visible non-tail entry has no position in the mapped array.
                guard wasTail else { return false }
                index = entries.count
                entries.append(mapped)
            }
        }

        changedAt = min(changedAt ?? index, index)
        return true
    }

    private func mappedIndex(for id: String, wasTail: Bool) -> Int? {
        if entries.last?.id == id { return entries.indices.last }
        return wasTail ? nil : entries.firstIndex { $0.id == id }
    }

    private func rebuildRows(around changedIndex: Int) {
        guard !rows.isEmpty else {
            rebuildRows(fromRow: 0, entryIndex: 0)
            return
        }
        // A removal can merge tool runs. An append can make the former newest entry groupable.
        let target = max(0, changedIndex - 1)
        var low = 0
        var high = rowStarts.count
        while low < high {
            let middle = (low + high) / 2
            if rowStarts[middle] <= target { low = middle + 1 } else { high = middle }
        }
        var first = max(0, low - 1)
        while first > 0, Self.isToolRow(rows[first]), Self.isToolRow(rows[first - 1]) {
            first -= 1
        }
        rebuildRows(fromRow: first, entryIndex: rowStarts[first])
    }

    private func rebuildRows(fromRow first: Int, entryIndex start: Int) {
        let suffix = start == 0 ? entries : Array(entries.dropFirst(start))
        let replacement = RemiTranscriptGrouping.rows(for: suffix, pinnedEntryIDs: pins)
        rows.replaceSubrange(first..., with: replacement)
        rowStarts.removeSubrange(first...)
        var offset = start
        for row in replacement {
            rowStarts.append(offset)
            switch row {
            case .entry: offset += 1
            case .toolGroup(let group): offset += group.count
            }
        }
        rowVersion &+= 1
    }

    private static func isToolRow(_ row: RemiTranscriptRow) -> Bool {
        switch row {
        case .toolGroup: true
        case .entry(let entry): if case .tool = entry { true } else { false }
        }
    }
}
