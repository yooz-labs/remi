import CoreGraphics
import Foundation
import ImageIO

/// Lifecycle phase of a locally sent image preview held in memory for one outgoing request.
public enum OwnSentImagePhase: Sendable, Equatable {
    /// Normalized bytes are in memory; the small strip preview has not finished decoding yet.
    case waiting
    /// The small strip preview (at most 640 px on the long side) is ready in memory.
    case ready
    /// Decoding the preview failed; retained bytes were released and only the count remains.
    case failed
    /// Evicted under the 64 MiB app-wide cap; retained bytes were released and only the count remains.
    case evicted
}

/// Immutable display snapshot for one outgoing row's locally sent image.
public struct OwnSentImageState: Sendable, Equatable {
    public let presentationID: String
    public let requestID: String
    public let phase: OwnSentImagePhase
    public let pixelWidth: Int
    public let pixelHeight: Int
    public let isImageOnly: Bool
    /// Non-nil only while encoded bytes remain in memory and can open in the viewer.
    public let openToken: UUID?
    public let count: Int

    public var canOpen: Bool { openToken != nil }

    public init(
        presentationID: String,
        requestID: String,
        phase: OwnSentImagePhase,
        pixelWidth: Int,
        pixelHeight: Int,
        isImageOnly: Bool,
        openToken: UUID?,
        count: Int = 1
    ) {
        self.presentationID = presentationID
        self.requestID = requestID
        self.phase = phase
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
        self.isImageOnly = isImageOnly
        self.openToken = openToken
        self.count = count
    }
}

/// Accounted memory breakdown for local sent images (all in bytes).
public struct OwnSentImageMemoryStats: Sendable, Equatable {
    public let encodedBytes: Int
    public let previewBytes: Int
    public let viewerBytes: Int
    public let inFlightBytes: Int
    public let peakBytes: Int
    public let maxBytes: Int

    public var totalBytes: Int { encodedBytes + previewBytes + viewerBytes + inFlightBytes }
}

/// Off-main-actor ImageIO decoder and conservative surface estimator for local sent images.
enum OwnSentImageDecoder {
    static let stripMaxPixelSize = 640
    static let viewerMaxPixelSize = 2_048

    /// Conservative upper bound of an 8-bit RGBA/BGRA CGImage surface charged BEFORE allocating.
    nonisolated static func estimatedSurfaceBytes(width: Int, height: Int, maxSide: Int) -> Int {
        guard width > 0, height > 0, maxSide > 0 else { return 0 }
        let longest = max(width, height)
        let targetWidth: Int
        let targetHeight: Int
        if longest <= maxSide {
            targetWidth = width
            targetHeight = height
        } else {
            let scale = Double(maxSide) / Double(longest)
            targetWidth = max(1, Int((Double(width) * scale).rounded(.up)))
            targetHeight = max(1, Int((Double(height) * scale).rounded(.up)))
        }
        let bytesPerRow = ((targetWidth * 4) + 63) & ~63
        let (total, overflow) = bytesPerRow.multipliedReportingOverflow(by: targetHeight)
        return overflow ? Int.max : total
    }

    nonisolated static func surfaceBytes(of image: CGImage) -> Int {
        let (total, overflow) = image.bytesPerRow.multipliedReportingOverflow(by: image.height)
        return overflow ? Int.max : total
    }

    nonisolated static func decode(data: Data, maxPixelSize: Int) -> CGImage? {
        precondition(!Thread.isMainThread, "OwnSentImageDecoder must never run on the main actor")
        guard !data.isEmpty, maxPixelSize > 0 else { return nil }
        let sourceOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldAllowFloat: false,
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary),
              CGImageSourceGetCount(source) == 1
        else { return nil }
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, sourceOptions as CFDictionary) as? [CFString: Any]
        let rawWidth = (properties?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        let rawHeight = (properties?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        let boundedSide = rawWidth > 0 && rawHeight > 0
            ? max(1, min(maxPixelSize, max(rawWidth, rawHeight)))
            : maxPixelSize
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: boundedSide,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}

/// Memory-only store for a person's own staged and sent images, bounded app-wide to 64 MiB.
///
/// Accounts for retained encoded bytes, decoded strip previews (<= 640 px), the open viewer
/// surface (<= 2,048 px), and reserved work in flight. Evicts oldest entries first while keeping
/// a count on the outgoing row. Never writes to disk, journals, preferences, or logs.
@MainActor
final class OwnSentImageStore {
    static let defaultMaxBytes = 64 * 1024 * 1024

    struct RowKey: Hashable {
        let groupID: OutgoingGroupID
        let requestID: String
    }

    private final class StagedEntry {
        let sequence: UInt64
        let uploadID: UUID
        let key: MachineSessionKey
        let binding: AttachedBinding
        let mediaType: ImageMediaType
        let pixelWidth: Int
        let pixelHeight: Int
        var data: Data?
        var evicted: Bool

        var encodedBytes: Int { data?.count ?? 0 }

        init(
            sequence: UInt64,
            uploadID: UUID,
            key: MachineSessionKey,
            binding: AttachedBinding,
            mediaType: ImageMediaType,
            pixelWidth: Int,
            pixelHeight: Int,
            data: Data?,
            evicted: Bool
        ) {
            self.sequence = sequence
            self.uploadID = uploadID
            self.key = key
            self.binding = binding
            self.mediaType = mediaType
            self.pixelWidth = pixelWidth
            self.pixelHeight = pixelHeight
            self.data = data
            self.evicted = evicted
        }
    }

    private final class BoundEntry {
        let sequence: UInt64
        let rowKey: RowKey
        let presentationID: String
        let key: MachineSessionKey
        let binding: AttachedBinding
        let mediaType: ImageMediaType
        let pixelWidth: Int
        let pixelHeight: Int
        let isImageOnly: Bool
        var token: UUID?
        var data: Data?
        var preview: CGImage?
        var previewBytes = 0
        var phase: OwnSentImagePhase
        var previewJobID: UUID?
        var previewTask: Task<Void, Never>?

        var encodedBytes: Int { data?.count ?? 0 }

        init(
            sequence: UInt64,
            rowKey: RowKey,
            presentationID: String,
            key: MachineSessionKey,
            binding: AttachedBinding,
            mediaType: ImageMediaType,
            pixelWidth: Int,
            pixelHeight: Int,
            isImageOnly: Bool,
            data: Data?,
            evicted: Bool
        ) {
            self.sequence = sequence
            self.rowKey = rowKey
            self.presentationID = presentationID
            self.key = key
            self.binding = binding
            self.mediaType = mediaType
            self.pixelWidth = pixelWidth
            self.pixelHeight = pixelHeight
            self.isImageOnly = isImageOnly
            self.data = data
            self.token = data != nil ? UUID() : nil
            self.phase = evicted || data == nil ? .evicted : .waiting
        }

        func state() -> OwnSentImageState {
            OwnSentImageState(
                presentationID: presentationID,
                requestID: rowKey.requestID,
                phase: phase,
                pixelWidth: pixelWidth,
                pixelHeight: pixelHeight,
                isImageOnly: isImageOnly,
                openToken: token,
                count: 1
            )
        }
    }

    private struct ActiveViewer {
        let rowKey: RowKey
        let token: UUID
        let image: CGImage
        let bytes: Int
    }

    private struct InFlightJob {
        let id: UUID
        let reservedSurfaceBytes: Int
        /// When an owning entry drops `data` while its detached decode still holds a copy,
        /// keep those bytes accounted until the detached task exits.
        var orphanedDataBytes = 0
        var totalBytes: Int { reservedSurfaceBytes + orphanedDataBytes }
    }

    var maxBytes: Int
    var onChange: (() -> Void)?
    var onViewerReleased: (() -> Void)?

    private var nextSequence: UInt64 = 0
    private var globalEpoch: UInt64 = 0
    private var viewerEpoch: UInt64 = 0
    private var staged: [UUID: StagedEntry] = [:]
    private var bound: [RowKey: BoundEntry] = [:]
    private var rowKeyByPresentationID: [String: RowKey] = [:]
    private var activeViewer: ActiveViewer?
    private var viewerJobID: UUID?
    private var viewerJobRowKey: RowKey?
    private var viewerTask: Task<CGImage?, Never>?
    private var inFlightJobs: [UUID: InFlightJob] = [:]
    private var peakBytes = 0

    #if DEBUG
    /// Test hooks for observing, holding, or failing off-actor decodes without changing production paths.
    var previewDecoder: (@Sendable (Data, Int) async -> CGImage?)?
    var viewerDecoder: (@Sendable (Data, Int) async -> CGImage?)?
    private(set) var stripDecodeStartCount = 0
    private(set) var viewerDecodeStartCount = 0
    #endif

    init(maxBytes: Int = defaultMaxBytes) {
        self.maxBytes = max(0, maxBytes)
    }

    var memoryStats: OwnSentImageMemoryStats {
        OwnSentImageMemoryStats(
            encodedBytes: encodedBytes,
            previewBytes: previewBytes,
            viewerBytes: viewerBytes,
            inFlightBytes: inFlightBytes,
            peakBytes: peakBytes,
            maxBytes: maxBytes
        )
    }

    var encodedBytes: Int {
        staged.values.reduce(0) { $0 + $1.encodedBytes }
            + bound.values.reduce(0) { $0 + $1.encodedBytes }
    }

    var previewBytes: Int {
        bound.values.reduce(0) { $0 + $1.previewBytes }
    }

    var viewerBytes: Int {
        activeViewer?.bytes ?? 0
    }

    var inFlightBytes: Int {
        inFlightJobs.values.reduce(0) { $0 + $1.totalBytes }
    }

    var totalBytes: Int {
        encodedBytes + previewBytes + viewerBytes + inFlightBytes
    }

    var hasActiveEntries: Bool {
        !staged.isEmpty || !bound.isEmpty || activeViewer != nil
    }

    func sessionsWithEntries(machineID: String) -> Set<MachineSessionKey> {
        var result: Set<MachineSessionKey> = []
        for entry in staged.values where entry.key.machineID == machineID { result.insert(entry.key) }
        for entry in bound.values where entry.key.machineID == machineID { result.insert(entry.key) }
        return result
    }

    // MARK: - Staging & Binding

    /// Offers normalized PNG/JPEG bytes from an admitted upload runtime before any send claims it.
    func offerStaged(
        uploadID: UUID,
        key: MachineSessionKey,
        binding: AttachedBinding,
        mediaType: ImageMediaType,
        data: Data,
        pixelWidth: Int,
        pixelHeight: Int
    ) {
        staged.removeValue(forKey: uploadID)
        let seq = takeSequence()
        let fits = makeRoom(for: data.count, protectingStaged: uploadID, protectingRow: nil)
        let entry = StagedEntry(
            sequence: seq,
            uploadID: uploadID,
            key: key,
            binding: binding,
            mediaType: mediaType,
            pixelWidth: pixelWidth,
            pixelHeight: pixelHeight,
            data: fits ? data : nil,
            evicted: !fits
        )
        staged[uploadID] = entry
        recordPeak()
        onChange?()
    }

    /// Discards an unbound staged upload (cancelled, expired, dismissed, or replaced before send).
    func discardStaged(uploadID: UUID) {
        guard staged.removeValue(forKey: uploadID) != nil else { return }
        onChange?()
    }

    /// Discards every unbound staged upload (for example when background/lock retires upload runtimes).
    func discardAllStaged() {
        guard !staged.isEmpty else { return }
        staged.removeAll()
        onChange?()
    }

    /// Binds staged normalized bytes from `uploadID` to one tracked outgoing row.
    /// Does not start decoding yet so One line performs zero display decodes before a tap.
    @discardableResult
    func bindToOutgoing(
        uploadID: UUID,
        groupID: OutgoingGroupID,
        requestID: String,
        presentationID: String,
        key: MachineSessionKey,
        binding: AttachedBinding,
        isImageOnly: Bool
    ) -> Bool {
        guard let stagedEntry = staged.removeValue(forKey: uploadID) else { return false }
        guard stagedEntry.key == key, stagedEntry.binding == binding else { return false }
        let rowKey = RowKey(groupID: groupID, requestID: requestID)
        if let existing = bound.removeValue(forKey: rowKey) {
            retireBoundEntry(existing)
        }
        let entry = BoundEntry(
            sequence: stagedEntry.sequence,
            rowKey: rowKey,
            presentationID: presentationID,
            key: key,
            binding: binding,
            mediaType: stagedEntry.mediaType,
            pixelWidth: stagedEntry.pixelWidth,
            pixelHeight: stagedEntry.pixelHeight,
            isImageOnly: isImageOnly,
            data: stagedEntry.data,
            evicted: stagedEntry.evicted
        )
        bound[rowKey] = entry
        rowKeyByPresentationID[presentationID] = rowKey
        recordPeak()
        onChange?()
        return true
    }

    /// Frees the outgoing row's display copy (strip preview and open viewer) and returns its
    /// encoded bytes to the still-live staged upload runtime (unchanged-draft refusal or put-back).
    func returnToStaged(uploadID: UUID, groupID: OutgoingGroupID, requestID: String) {
        let rowKey = RowKey(groupID: groupID, requestID: requestID)
        guard let entry = bound.removeValue(forKey: rowKey) else { return }
        rowKeyByPresentationID.removeValue(forKey: entry.presentationID)
        if activeViewer?.rowKey == rowKey || viewerJobRowKey == rowKey {
            releaseViewerDisplay(bumpEpoch: true, transferOrphanedDataBytes: 0)
        }
        if let task = entry.previewTask {
            task.cancel()
            entry.previewTask = nil
            entry.previewJobID = nil
        }
        entry.preview = nil
        entry.previewBytes = 0
        entry.token = nil

        let returned = StagedEntry(
            sequence: entry.sequence,
            uploadID: uploadID,
            key: entry.key,
            binding: entry.binding,
            mediaType: entry.mediaType,
            pixelWidth: entry.pixelWidth,
            pixelHeight: entry.pixelHeight,
            data: entry.data,
            evicted: entry.data == nil
        )
        staged[uploadID] = returned
        recordPeak()
        onChange?()
    }

    // MARK: - Queries

    func state(presentationID: String, session: MachineSessionKey) -> OwnSentImageState? {
        guard let rowKey = rowKeyByPresentationID[presentationID],
              let entry = bound[rowKey],
              entry.key == session
        else { return nil }
        return entry.state()
    }

    func preview(presentationID: String, session: MachineSessionKey) -> CGImage? {
        guard let rowKey = rowKeyByPresentationID[presentationID],
              let entry = bound[rowKey],
              entry.key == session,
              entry.phase == .ready
        else { return nil }
        return entry.preview
    }

    // MARK: - Strip Preview Decode (<= 640 px, Off Main Actor)

    func requestPreview(presentationID: String, session: MachineSessionKey) {
        guard let rowKey = rowKeyByPresentationID[presentationID],
              let entry = bound[rowKey],
              entry.key == session,
              entry.phase == .waiting,
              entry.preview == nil,
              entry.previewJobID == nil,
              let data = entry.data,
              let token = entry.token
        else { return }

        let estimate = OwnSentImageDecoder.estimatedSurfaceBytes(
            width: entry.pixelWidth,
            height: entry.pixelHeight,
            maxSide: OwnSentImageDecoder.stripMaxPixelSize
        )
        guard makeRoom(for: estimate, protectingStaged: nil, protectingRow: rowKey) else {
            evictBoundEntry(entry)
            onChange?()
            return
        }

        let jobID = UUID()
        inFlightJobs[jobID] = InFlightJob(id: jobID, reservedSurfaceBytes: estimate)
        recordPeak()
        entry.previewJobID = jobID

        let epoch = globalEpoch
        #if DEBUG
        let decoder = previewDecoder
        stripDecodeStartCount += 1
        #else
        let decoder: (@Sendable (Data, Int) async -> CGImage?)? = nil
        #endif

        let task = Task.detached(priority: .userInitiated) {
            let decoded: CGImage?
            if Task.isCancelled {
                decoded = nil
            } else if let decoder {
                decoded = await decoder(data, OwnSentImageDecoder.stripMaxPixelSize)
            } else {
                decoded = OwnSentImageDecoder.decode(data: data, maxPixelSize: OwnSentImageDecoder.stripMaxPixelSize)
            }
            await MainActor.run { [weak self] in
                self?.finishPreviewJob(jobID: jobID, rowKey: rowKey, token: token, epoch: epoch, image: decoded)
            }
        }
        entry.previewTask = task
    }

    private func finishPreviewJob(
        jobID: UUID,
        rowKey: RowKey,
        token: UUID,
        epoch: UInt64,
        image: CGImage?
    ) {
        inFlightJobs.removeValue(forKey: jobID)
        guard globalEpoch == epoch,
              let entry = bound[rowKey],
              entry.token == token,
              entry.previewJobID == jobID,
              entry.phase == .waiting
        else {
            return
        }
        entry.previewJobID = nil
        entry.previewTask = nil

        guard let image else {
            // Decode failed: release unopenable bytes and keep count fallback only.
            if activeViewer?.rowKey == rowKey || viewerJobRowKey == rowKey {
                releaseViewerDisplay(bumpEpoch: true, transferOrphanedDataBytes: entry.encodedBytes)
            }
            entry.data = nil
            entry.token = nil
            entry.preview = nil
            entry.previewBytes = 0
            entry.phase = .failed
            onChange?()
            return
        }

        let actualBytes = OwnSentImageDecoder.surfaceBytes(of: image)
        guard makeRoom(for: actualBytes, protectingStaged: nil, protectingRow: rowKey) else {
            evictBoundEntry(entry)
            onChange?()
            return
        }

        entry.preview = image
        entry.previewBytes = actualBytes
        entry.phase = .ready
        recordPeak()
        onChange?()
    }

    // MARK: - Viewer Decode (<= 2,048 px, Charged Before Allocation)

    func loadViewerImage(presentationID: String, token: UUID, session: MachineSessionKey) async -> CGImage? {
        guard let rowKey = rowKeyByPresentationID[presentationID],
              let entry = bound[rowKey],
              entry.key == session,
              entry.token == token,
              let data = entry.data
        else { return nil }

        if let active = activeViewer, active.rowKey == rowKey, active.token == token {
            return active.image
        }

        // Release any previous viewer surface before charging the new one.
        releaseViewerDisplay(bumpEpoch: false, transferOrphanedDataBytes: 0)

        let estimate = OwnSentImageDecoder.estimatedSurfaceBytes(
            width: entry.pixelWidth,
            height: entry.pixelHeight,
            maxSide: OwnSentImageDecoder.viewerMaxPixelSize
        )
        guard makeRoom(for: estimate, protectingStaged: nil, protectingRow: rowKey) else {
            return entry.preview
        }

        let jobID = UUID()
        inFlightJobs[jobID] = InFlightJob(id: jobID, reservedSurfaceBytes: estimate)
        recordPeak()

        let epoch = globalEpoch
        let currentViewerEpoch = viewerEpoch
        #if DEBUG
        let decoder = viewerDecoder
        viewerDecodeStartCount += 1
        #else
        let decoder: (@Sendable (Data, Int) async -> CGImage?)? = nil
        #endif

        let task = Task.detached(priority: .userInitiated) { () -> CGImage? in
            if Task.isCancelled { return nil }
            if let decoder {
                return await decoder(data, OwnSentImageDecoder.viewerMaxPixelSize)
            }
            return OwnSentImageDecoder.decode(data: data, maxPixelSize: OwnSentImageDecoder.viewerMaxPixelSize)
        }
        viewerTask = task
        viewerJobID = jobID
        viewerJobRowKey = rowKey

        let decoded = await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }

        inFlightJobs.removeValue(forKey: jobID)
        if viewerJobID == jobID {
            viewerJobID = nil
            viewerJobRowKey = nil
            viewerTask = nil
        }

        guard !Task.isCancelled,
              globalEpoch == epoch,
              viewerEpoch == currentViewerEpoch,
              let current = bound[rowKey],
              current.key == session,
              current.token == token,
              let decoded
        else {
            return nil
        }

        let actualBytes = OwnSentImageDecoder.surfaceBytes(of: decoded)
        guard makeRoom(for: actualBytes, protectingStaged: nil, protectingRow: rowKey) else {
            return current.preview
        }

        activeViewer = ActiveViewer(rowKey: rowKey, token: token, image: decoded, bytes: actualBytes)
        recordPeak()
        onChange?()
        return decoded
    }

    func releaseViewerDisplay() {
        releaseViewerDisplay(bumpEpoch: true, transferOrphanedDataBytes: 0)
    }

    private func releaseViewerDisplay(bumpEpoch: Bool, transferOrphanedDataBytes: Int) {
        let hadViewer = activeViewer != nil || viewerTask != nil
        if bumpEpoch { viewerEpoch &+= 1 }
        if let jobID = viewerJobID, transferOrphanedDataBytes > 0 {
            inFlightJobs[jobID]?.orphanedDataBytes += transferOrphanedDataBytes
        }
        viewerTask?.cancel()
        viewerTask = nil
        viewerJobID = nil
        viewerJobRowKey = nil
        activeViewer = nil
        if bumpEpoch {
            onViewerReleased?()
        }
        if hadViewer || bumpEpoch {
            onChange?()
        }
    }

    // MARK: - Forget & Clear

    func forget(groupID: OutgoingGroupID, requestID: String) {
        forget(groupID: groupID, requestIDs: [requestID])
    }

    func forget(groupID: OutgoingGroupID, requestIDs: Set<String>) {
        var changed = false
        for requestID in requestIDs {
            let rowKey = RowKey(groupID: groupID, requestID: requestID)
            if let entry = bound.removeValue(forKey: rowKey) {
                retireBoundEntry(entry)
                changed = true
            }
        }
        if changed { onChange?() }
    }

    func clear(session: MachineSessionKey, keepingBinding: AttachedBinding? = nil) {
        var changed = false
        for (id, entry) in Array(staged)
        where entry.key == session && (keepingBinding == nil || entry.binding != keepingBinding) {
            staged.removeValue(forKey: id)
            changed = true
        }
        for (rowKey, entry) in Array(bound)
        where entry.key == session && (keepingBinding == nil || entry.binding != keepingBinding) {
            bound.removeValue(forKey: rowKey)
            retireBoundEntry(entry)
            changed = true
        }
        if changed { onChange?() }
    }

    func clear(machineIDs: Set<String>, profileScopes: Set<OutgoingProfileScope> = []) {
        var changed = false
        for (id, entry) in Array(staged) where machineIDs.contains(entry.key.machineID) {
            staged.removeValue(forKey: id)
            changed = true
        }
        for (rowKey, entry) in Array(bound)
        where machineIDs.contains(entry.key.machineID) || profileScopes.contains(rowKey.groupID.profile) {
            bound.removeValue(forKey: rowKey)
            retireBoundEntry(entry)
            changed = true
        }
        if changed { onChange?() }
    }

    func clearAll() {
        globalEpoch &+= 1
        let hadAny = hasActiveEntries || !inFlightJobs.isEmpty
        staged.removeAll()
        for entry in bound.values {
            retireBoundEntry(entry)
        }
        bound.removeAll()
        rowKeyByPresentationID.removeAll()
        releaseViewerDisplay(bumpEpoch: true, transferOrphanedDataBytes: 0)
        if hadAny { onChange?() }
    }

    // MARK: - Eviction & Accounting

    private func takeSequence() -> UInt64 {
        nextSequence &+= 1
        return nextSequence
    }

    private func recordPeak() {
        let current = totalBytes
        if current > peakBytes { peakBytes = current }
    }

    /// Evicts oldest entries until `totalBytes + needed <= maxBytes`, or returns false when
    /// remaining bytes belong to the protected entry or in-flight work.
    private func makeRoom(for needed: Int, protectingStaged: UUID?, protectingRow: RowKey?) -> Bool {
        guard needed <= maxBytes else { return false }
        while totalBytes + needed > maxBytes {
            enum Candidate {
                case staged(StagedEntry)
                case bound(BoundEntry)

                var sequence: UInt64 {
                    switch self {
                    case .staged(let entry): entry.sequence
                    case .bound(let entry): entry.sequence
                    }
                }
            }

            // Prefer evicting items that immediately free bytes (no active detached task pinning `data`).
            var immediate: [Candidate] = []
            var pinned: [Candidate] = []
            for entry in staged.values where entry.uploadID != protectingStaged && entry.encodedBytes > 0 {
                immediate.append(.staged(entry))
            }
            for entry in bound.values where entry.rowKey != protectingRow && (entry.encodedBytes > 0 || entry.previewBytes > 0) {
                let freesNow = entry.previewBytes > 0 || (entry.encodedBytes > 0 && entry.previewJobID == nil && viewerJobRowKey != entry.rowKey)
                if freesNow { immediate.append(.bound(entry)) } else { pinned.append(.bound(entry)) }
            }

            if let oldest = immediate.min(by: { $0.sequence < $1.sequence }) {
                switch oldest {
                case .staged(let entry):
                    entry.data = nil
                    entry.evicted = true
                case .bound(let entry):
                    evictBoundEntry(entry)
                }
                continue
            }

            if let active = activeViewer, active.rowKey != protectingRow {
                releaseViewerDisplay(bumpEpoch: true, transferOrphanedDataBytes: 0)
                continue
            }

            if let oldestPinned = pinned.min(by: { $0.sequence < $1.sequence }) {
                if case .bound(let entry) = oldestPinned {
                    evictBoundEntry(entry)
                    // Only continue if bytes actually decreased (otherwise avoid infinite loop).
                    continue
                }
            }

            return false
        }
        return true
    }

    private func evictBoundEntry(_ entry: BoundEntry) {
        let dataCount = entry.encodedBytes
        let transferredToViewer = (viewerJobRowKey == entry.rowKey && viewerJobID != nil)
        if activeViewer?.rowKey == entry.rowKey || viewerJobRowKey == entry.rowKey {
            releaseViewerDisplay(bumpEpoch: true, transferOrphanedDataBytes: transferredToViewer ? dataCount : 0)
        }
        if let jobID = entry.previewJobID {
            entry.previewTask?.cancel()
            entry.previewTask = nil
            entry.previewJobID = nil
            if !transferredToViewer {
                inFlightJobs[jobID]?.orphanedDataBytes += dataCount
            }
        }
        entry.data = nil
        entry.preview = nil
        entry.previewBytes = 0
        entry.token = nil
        entry.phase = .evicted
    }

    private func retireBoundEntry(_ entry: BoundEntry) {
        rowKeyByPresentationID.removeValue(forKey: entry.presentationID)
        let dataCount = entry.encodedBytes
        let transferredToViewer = (viewerJobRowKey == entry.rowKey && viewerJobID != nil)
        if activeViewer?.rowKey == entry.rowKey || viewerJobRowKey == entry.rowKey {
            releaseViewerDisplay(bumpEpoch: true, transferOrphanedDataBytes: transferredToViewer ? dataCount : 0)
        }
        if let jobID = entry.previewJobID {
            entry.previewTask?.cancel()
            entry.previewTask = nil
            entry.previewJobID = nil
            if !transferredToViewer {
                inFlightJobs[jobID]?.orphanedDataBytes += dataCount
            }
        }
        entry.data = nil
        entry.preview = nil
        entry.previewBytes = 0
        entry.token = nil
    }
}
