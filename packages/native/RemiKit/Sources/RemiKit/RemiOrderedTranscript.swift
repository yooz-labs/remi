/// A mutable reference-type transcript used on MachineStore's main actor.
///
/// This type is not `Sendable`. Do not pass it between actors or mutate it while
/// consuming one of its sequence iterators.
///
/// Each `entryUuid` maps to one node in the ordered linked list. A new UUID is
/// appended. A duplicate replaces its message and is appended at the end.
/// The UUID dictionary provides expected O(1) lookup.
///
/// Replaced nodes remain as tombstones until at least 64 replacements have
/// accumulated and tombstones are no fewer than live entries. Compaction then
/// visits at most as many live nodes as accumulated tombstones, making the
/// compaction work amortized O(1) per replacement.
///
/// `entries` allocates an O(n) array snapshot on each call and reserves the
/// current live count. The boards use `compactMappedSuffix(_:_:)` to visit only their newest
/// entries.
///
/// MachineStore stores a transcript reference in `transcriptsBySession` so
/// Observation publishes the change. After a mutation it stores the same
/// reference again, which copies nothing; the first load of a session stores
/// its staged instance as the first publication.
public final class RemiOrderedTranscript: Sequence {
    public typealias Element = TranscriptContentMessage

    public struct Mutation {
        public enum Kind: Equatable {
            case append
            case replaceAtEnd(wasTail: Bool)
            case replaceInPlace(wasTail: Bool)
        }

        public let message: Element
        public let kind: Kind
    }

    private static let journalCapacity = 128
    private var journal = [Mutation?](repeating: nil, count: journalCapacity)
    private var journalEnd = 0
    private var journalCount = 0
    public private(set) var revision: UInt64 = 0

    /// Returns a contiguous run since the given revision. A gap or wrap requires a fresh snapshot.
    public func mutations(after oldRevision: UInt64) -> [Mutation]? {
        guard oldRevision <= revision else { return nil }
        let distance = revision &- oldRevision
        guard distance <= UInt64(journalCount) else { return nil }
        let count = Int(distance)
        let start = journalEnd + Self.journalCapacity - count
        var mutations: [Mutation] = []
        mutations.reserveCapacity(count)
        for offset in 0..<count {
            guard let mutation = journal[(start + offset) % Self.journalCapacity] else { return nil }
            mutations.append(mutation)
        }
        return mutations
    }

    private func recordMutation(_ message: Element, kind: Mutation.Kind) {
        revision &+= 1
        journal[journalEnd] = Mutation(message: message, kind: kind)
        journalEnd = (journalEnd + 1) % Self.journalCapacity
        journalCount = Swift.min(journalCount + 1, Self.journalCapacity)
    }

    private struct Node {
        var message: Element?
        var previous: Int?
        var next: Int?
    }

    public struct Iterator: IteratorProtocol {
        private let transcript: RemiOrderedTranscript
        private var nextNode: Int?

        fileprivate init(transcript: RemiOrderedTranscript, firstNode: Int?) {
            self.transcript = transcript
            nextNode = firstNode
        }

        public mutating func next() -> Element? {
            while let nodeIndex = nextNode {
                let node = transcript.nodes[nodeIndex]
                nextNode = node.next
                guard let message = node.message else { continue }
                transcript.recordElementVisit()
                return message
            }
            return nil
        }
    }

    private var nodes: [Node] = []
    private var nodeByEntryUUID: [String: Int] = [:]
    private var firstNode: Int?
    private var lastNode: Int?
    private var tombstoneCount = 0
    private var liveCount = 0

    /// Counts node visits and moves performed by updates and ordered reads.
    /// Internal so tests can guard work without making timing assertions.
    #if DEBUG
    private(set) var testingElementVisits = 0
    #endif

    private let minimumTombstonesBeforeCompaction = 64

    public init() {}

    public var count: Int { liveCount }

    public var underestimatedCount: Int { liveCount }

    /// An array snapshot in transcript order for UI and storage readers.
    public var entries: [Element] {
        var snapshot: [Element] = []
        snapshot.reserveCapacity(liveCount)
        snapshot.append(contentsOf: self)
        return snapshot
    }

    /// Returns the newest entries in transcript order without traversing older ones.
    public func suffix(_ maxLength: Int) -> [Element] {
        compactMappedSuffix(maxLength) { $0 }
    }

    /// Visits entries newest first until it collects the requested number of non-nil
    /// values, then returns those values in transcript order.
    public func compactMappedSuffix<Result>(
        _ maxLength: Int, _ transform: (Element) -> Result?
    ) -> [Result] {
        guard maxLength > 0 else { return [] }
        var reversed: [Result] = []
        reversed.reserveCapacity(Swift.min(maxLength, liveCount))
        var nodeIndex = lastNode
        while let index = nodeIndex, reversed.count < maxLength {
            let node = nodes[index]
            nodeIndex = node.previous
            if let message = node.message {
                recordElementVisit()
                if let value = transform(message) { reversed.append(value) }
            }
        }
        return Array(reversed.reversed())
    }

    public func makeIterator() -> Iterator {
        Iterator(transcript: self, firstNode: firstNode)
    }

    func hasEntry(_ entryUuid: String) -> Bool {
        nodeByEntryUUID[entryUuid] != nil
    }

    /// Add an entry or update an existing UUID's message in place without moving it.
    func updateInPlace(_ message: Element) {
        if let existingNode = nodeByEntryUUID[message.entryUuid] {
            nodes[existingNode].message = message
            recordElementVisit()
            recordMutation(message, kind: .replaceInPlace(wasTail: existingNode == lastNode))
        } else {
            append(message)
            recordMutation(message, kind: .append)
        }
    }

    /// Reconciles an authoritative completed replay into this published transcript.
    /// When any existing UUID appears in `staged`, `staged` supplies the complete
    /// canonical order without duplicates; otherwise (e.g. a delta-only refresh),
    /// `staged` entries update or append after existing entries.
    func reconcileCompletedReplay(with staged: RemiOrderedTranscript) {
        var sharesEntries = false
        for message in staged where nodeByEntryUUID[message.entryUuid] != nil {
            sharesEntries = true
            break
        }
        guard sharesEntries else {
            for message in staged { updateInPlace(message) }
            return
        }
        nodes = staged.nodes
        nodeByEntryUUID = staged.nodeByEntryUUID
        firstNode = staged.firstNode
        lastNode = staged.lastNode
        tombstoneCount = staged.tombstoneCount
        liveCount = staged.liveCount
        revision &+= 1
        journal = [Mutation?](repeating: nil, count: Self.journalCapacity)
        journalEnd = 0
        journalCount = 0
    }

    /// Add an entry or replace its UUID and move the replacement to the end.
    func apply(_ message: Element) {
        let kind: Mutation.Kind
        if let oldNode = nodeByEntryUUID.removeValue(forKey: message.entryUuid) {
            kind = .replaceAtEnd(wasTail: oldNode == lastNode)
            unlink(oldNode)
            nodes[oldNode].message = nil
            nodes[oldNode].previous = nil
            nodes[oldNode].next = nil
            tombstoneCount += 1
            liveCount -= 1
            recordElementVisit()
        } else {
            kind = .append
        }

        append(message)
        compactIfNeeded()
        recordMutation(message, kind: kind)
    }

    private func append(_ message: Element) {
        let newNode = nodes.count
        nodes.append(Node(message: message, previous: lastNode, next: nil))
        if let lastNode {
            nodes[lastNode].next = newNode
        } else {
            firstNode = newNode
        }
        lastNode = newNode
        nodeByEntryUUID[message.entryUuid] = newNode
        liveCount += 1
        recordElementVisit()
    }

    private func unlink(_ nodeIndex: Int) {
        let previous = nodes[nodeIndex].previous
        let next = nodes[nodeIndex].next
        if let previous {
            nodes[previous].next = next
        } else {
            firstNode = next
        }
        if let next {
            nodes[next].previous = previous
        } else {
            lastNode = previous
        }
    }

    private func compactIfNeeded() {
        guard tombstoneCount >= minimumTombstonesBeforeCompaction,
              tombstoneCount >= liveCount else { return }

        var compactedNodes: [Node] = []
        compactedNodes.reserveCapacity(liveCount)
        var compactedIndex: [String: Int] = [:]
        compactedIndex.reserveCapacity(liveCount)
        var nodeIndex = firstNode

        while let index = nodeIndex {
            let node = nodes[index]
            nodeIndex = node.next
            guard let message = node.message else { continue }

            let newIndex = compactedNodes.count
            compactedNodes.append(Node(
                message: message,
                previous: newIndex == 0 ? nil : newIndex - 1,
                next: nil
            ))
            if newIndex > 0 { compactedNodes[newIndex - 1].next = newIndex }
            compactedIndex[message.entryUuid] = newIndex
            recordElementVisit()
        }

        nodes = compactedNodes
        nodeByEntryUUID = compactedIndex
        firstNode = nodes.isEmpty ? nil : 0
        lastNode = nodes.indices.last
        tombstoneCount = 0
    }

    private func recordElementVisit() {
        #if DEBUG
        testingElementVisits += 1
        #endif
    }
}
