import CoreGraphics
import Foundation
import ImageIO

/// Lifecycle phase of a locally sent image preview held in memory for one outgoing request.
public enum OwnSentImagePhase: Sendable, Equatable {
    /// Normalized bytes are in memory; the small strip preview has not finished decoding yet.
    case waiting
    /// The small strip preview (at most 640 px on the long side) is ready in memory.
    case ready
    /// Decoding failed; retained bytes were released and only the count remains.
    case failed
    /// Evicted under the 64 MiB app-wide cap; retained bytes were released and only the count remains.
    case evicted
}

/// Explicit outcome of loading a locally sent image for the viewer.
public enum OwnSentImageViewerLoadResult: @unchecked Sendable {
    case loaded(CGImage)
    case cancelled
    case budgetRefused
    case failed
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

/// Off-main-actor ImageIO decoder and conservative surface/workspace estimator for local sent images.
enum OwnSentImageDecoder {
    static let stripMaxPixelSize = 640
    static let viewerMaxPixelSize = 2_048

    /// Conservative per-format upper bound of transformed decoded output (including EXIF
    /// 90/270-degree row layout and >8-bit channel depth) plus ImageIO source-resolution,
    /// progressive-JPEG, and EXIF-transform working buffers, charged BEFORE spawning any decode.
    nonisolated static func estimatedDecodeReservation(
        data: Data,
        width: Int,
        height: Int,
        maxSide: Int
    ) -> Int {
        guard maxSide > 0 else { return 0 }
        let meta = metadataProperties(data: data)
        let sourceWidth = max(width, meta.width)
        let sourceHeight = max(height, meta.height)
        guard sourceWidth > 0, sourceHeight > 0 else { return 0 }
        let bytesPerPixel = meta.bytesPerPixel
        let longest = max(sourceWidth, sourceHeight)
        let targetWidth: Int
        let targetHeight: Int
        if longest <= maxSide {
            targetWidth = sourceWidth
            targetHeight = sourceHeight
        } else {
            let scale = Double(maxSide) / Double(longest)
            targetWidth = max(1, Int((Double(sourceWidth) * scale).rounded(.up)))
            targetHeight = max(1, Int((Double(sourceHeight) * scale).rounded(.up)))
        }
        // Account for both unrotated and 90/270-degree EXIF-rotated row strides for the thumbnail.
        let unrotatedOut = alignedSurfaceBytes(width: targetWidth, height: targetHeight, bytesPerPixel: bytesPerPixel)
        let rotatedOut = alignedSurfaceBytes(width: targetHeight, height: targetWidth, bytesPerPixel: bytesPerPixel)
        let outputBound = max(unrotatedOut, rotatedOut)

        // Reserve full source-resolution ImageIO working buffers (both orientations), plus
        // progressive-JPEG multi-scan coefficient buffers and EXIF rotation scratch when present.
        let unrotatedSource = alignedSurfaceBytes(width: sourceWidth, height: sourceHeight, bytesPerPixel: bytesPerPixel)
        let rotatedSource = alignedSurfaceBytes(width: sourceHeight, height: sourceWidth, bytesPerPixel: bytesPerPixel)
        let baseSourceWork = max(unrotatedSource, rotatedSource)
        var scratchWork = baseSourceWork
        if meta.isProgressiveJPEG {
            let (withProgressive, overflow) = scratchWork.addingReportingOverflow(baseSourceWork)
            scratchWork = overflow ? Int.max : withProgressive
        }
        if meta.hasExifTransform {
            let (withRotate, overflow) = scratchWork.addingReportingOverflow(baseSourceWork / 2)
            scratchWork = overflow ? Int.max : withRotate
        }
        let sourceWorkBound = max(scratchWork, data.count)

        let (total, overflow) = outputBound.addingReportingOverflow(sourceWorkBound)
        return overflow ? Int.max : total
    }

    private nonisolated static func alignedSurfaceBytes(width: Int, height: Int, bytesPerPixel: Int) -> Int {
        let (rowRaw, rowOverflow) = width.multipliedReportingOverflow(by: bytesPerPixel)
        guard !rowOverflow else { return Int.max }
        let (padded, padOverflow) = rowRaw.addingReportingOverflow(63)
        guard !padOverflow else { return Int.max }
        let bytesPerRow = padded & ~63
        let (total, totalOverflow) = bytesPerRow.multipliedReportingOverflow(by: height)
        return totalOverflow ? Int.max : total
    }

    private nonisolated static func metadataProperties(
        data: Data
    ) -> (width: Int, height: Int, bytesPerPixel: Int, hasExifTransform: Bool, isProgressiveJPEG: Bool) {
        let opts: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldAllowFloat: false,
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, opts as CFDictionary),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, opts as CFDictionary) as? [CFString: Any]
        else { return (0, 0, 4, false, scanJPEGIsProgressive(data)) }
        let width = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
        let height = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
        let depth = (props[kCGImagePropertyDepth] as? NSNumber)?.intValue ?? 8
        let orientation = (props[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
        let jfifProgressive = ((props[kCGImagePropertyJFIFDictionary] as? [CFString: Any])?[kCGImagePropertyJFIFIsProgressive] as? NSNumber)?.boolValue ?? false
        let isProgressive = jfifProgressive || scanJPEGIsProgressive(data)
        return (max(0, width), max(0, height), depth > 8 ? 8 : 4, orientation != 1, isProgressive)
    }

    /// Scans JPEG segment markers for a progressive Start-of-Frame marker (SOF2/6/10/14) before SOS.
    nonisolated static func scanJPEGIsProgressive(_ data: Data) -> Bool {
        let count = data.count
        guard count >= 4, data[0] == 0xFF, data[1] == 0xD8 else { return false }
        var index = 2
        while index + 1 < count {
            // Skip any fill 0xFF bytes before marker code.
            guard data[index] == 0xFF else { return false }
            while index < count, data[index] == 0xFF { index += 1 }
            guard index < count else { return false }
            let marker = data[index]
            index += 1
            // Standalone markers with no length field (SOI, EOI, RST0..RST7, TEM).
            if marker == 0xD8 || marker == 0xD9 || marker == 0x01 || (0xD0...0xD7).contains(marker) {
                if marker == 0xD9 { return false }
                continue
            }
            // Start of Scan: image entropy data begins, no SOF markers follow.
            if marker == 0xDA { return false }
            // Progressive DCT SOF markers (SOF2, SOF6, SOF10, SOF14).
            if marker == 0xC2 || marker == 0xC6 || marker == 0xCA || marker == 0xCE {
                return true
            }
            guard index + 1 < count else { return false }
            let length = (Int(data[index]) << 8) | Int(data[index + 1])
            guard length >= 2, index + length <= count else { return false }
            index += length
        }
        return false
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
/// Accounts for each retained encoded buffer once until the last draft, outgoing row, or
/// detached decode worker releases it, plus decoded strip previews (<= 640 px), the open viewer
/// surface (<= 2,048 px), and conservative decode workspace reservations. Evicts oldest entries
/// first while keeping a count on the outgoing row. Never writes to disk, journals, preferences,
/// or logs.
@MainActor
final class OwnSentImageStore {
    static let defaultMaxBytes = 64 * 1024 * 1024

    struct RowKey: Hashable {
        let groupID: OutgoingGroupID
        let requestID: String
    }

    private enum BufferOwner: Hashable {
        case staged(UUID)
        case bound(RowKey)
        case job(UUID)

        var isEntry: Bool {
            switch self {
            case .staged, .bound: true
            case .job: false
            }
        }
    }

    private struct RetainedBuffer {
        let id: UUID
        let byteCount: Int
        var owners: Set<BufferOwner>

        var hasEntryOwner: Bool { owners.contains(where: \.isEntry) }
    }

    private final class StagedEntry {
        let sequence: UInt64
        let uploadID: UUID
        let key: MachineSessionKey
        let binding: AttachedBinding
        let mediaType: ImageMediaType
        let pixelWidth: Int
        let pixelHeight: Int
        var bufferID: UUID?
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
            bufferID: UUID?,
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
            self.bufferID = bufferID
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
        var bufferID: UUID?
        var data: Data?
        var preview: CGImage?
        var previewBytes = 0
        var phase: OwnSentImagePhase
        var stripPublicationEpoch: UInt64 = 0
        var previewJobID: UUID?
        var previewTask: Task<Void, Never>?
        var retryStripOnDrain = false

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
            bufferID: UUID?,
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
            self.bufferID = bufferID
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
        let selectionID: UUID
        let rowKey: RowKey
        let token: UUID
        let image: CGImage
        let bytes: Int
    }

    private enum InFlightJobKind {
        case strip
        case viewer
    }

    private struct InFlightJob {
        let id: UUID
        let kind: InFlightJobKind
        let rowKey: RowKey
        let bufferID: UUID
        let reservedWorkspaceBytes: Int
    }

    var maxBytes: Int
    var onChange: (() -> Void)?
    var onViewerReleased: (() -> Void)?

    private var nextSequence: UInt64 = 0
    private var globalEpoch: UInt64 = 0
    private var viewerEpoch: UInt64 = 0
    private var retainedBuffers: [UUID: RetainedBuffer] = [:]
    private var staged: [UUID: StagedEntry] = [:]
    private var bound: [RowKey: BoundEntry] = [:]
    private var rowKeyByPresentationID: [String: RowKey] = [:]
    private var activeViewer: ActiveViewer?
    private var activeViewerSelectionID: UUID?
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
    func hasStaged(uploadID: UUID) -> Bool { staged[uploadID] != nil }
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

    /// Encoded bytes owned by live staged drafts or bound outgoing rows (counted once per buffer).
    var encodedBytes: Int {
        retainedBuffers.values.reduce(0) { $0 + ($1.hasEntryOwner ? $1.byteCount : 0) }
    }

    var previewBytes: Int {
        bound.values.reduce(0) { $0 + $1.previewBytes }
    }

    var viewerBytes: Int {
        activeViewer?.bytes ?? 0
    }

    /// Active decode workspace reservations plus encoded buffers still retained solely by detached workers.
    var inFlightBytes: Int {
        let workspaces = inFlightJobs.values.reduce(0) { $0 + $1.reservedWorkspaceBytes }
        let workerOnlyBuffers = retainedBuffers.values.reduce(0) { $0 + ($1.hasEntryOwner ? 0 : $1.byteCount) }
        return workspaces + workerOnlyBuffers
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

    // MARK: - Buffer Ownership Helpers

    private func registerNewBuffer(byteCount: Int, owner: BufferOwner) -> UUID {
        let id = UUID()
        retainedBuffers[id] = RetainedBuffer(id: id, byteCount: byteCount, owners: [owner])
        return id
    }

    private func retainBuffer(_ id: UUID, owner: BufferOwner) {
        retainedBuffers[id]?.owners.insert(owner)
    }

    private func releaseBuffer(_ id: UUID?, owner: BufferOwner) {
        guard let id, var buffer = retainedBuffers[id] else { return }
        buffer.owners.remove(owner)
        if buffer.owners.isEmpty {
            retainedBuffers.removeValue(forKey: id)
        } else {
            retainedBuffers[id] = buffer
        }
    }

    private func bufferHasOnlyEntryOwner(_ id: UUID?) -> Bool {
        guard let id, let buffer = retainedBuffers[id] else { return false }
        return buffer.owners.allSatisfy(\.isEntry) && buffer.owners.count == 1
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
        if let prior = staged.removeValue(forKey: uploadID) {
            releaseBuffer(prior.bufferID, owner: .staged(uploadID))
        }
        let seq = takeSequence()
        let fits = makeRoom(for: data.count, protectingStaged: uploadID, protectingRow: nil)
        let bufferID = fits ? registerNewBuffer(byteCount: data.count, owner: .staged(uploadID)) : nil
        let entry = StagedEntry(
            sequence: seq,
            uploadID: uploadID,
            key: key,
            binding: binding,
            mediaType: mediaType,
            pixelWidth: pixelWidth,
            pixelHeight: pixelHeight,
            bufferID: bufferID,
            data: fits ? data : nil,
            evicted: !fits
        )
        staged[uploadID] = entry
        recordPeak()
        onChange?()
    }

    /// Discards an unbound staged upload (cancelled, expired, dismissed, or replaced before send).
    func discardStaged(uploadID: UUID) {
        guard let removed = staged.removeValue(forKey: uploadID) else { return }
        releaseBuffer(removed.bufferID, owner: .staged(uploadID))
        onChange?()
    }

    /// Discards every unbound staged upload (for example when background/lock retires upload runtimes).
    func discardAllStaged() {
        guard !staged.isEmpty else { return }
        for (uploadID, entry) in staged {
            releaseBuffer(entry.bufferID, owner: .staged(uploadID))
        }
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
        guard stagedEntry.key == key, stagedEntry.binding == binding else {
            releaseBuffer(stagedEntry.bufferID, owner: .staged(uploadID))
            return false
        }
        let rowKey = RowKey(groupID: groupID, requestID: requestID)
        if let existing = bound.removeValue(forKey: rowKey) {
            retireBoundEntry(existing)
        }
        if let bufferID = stagedEntry.bufferID {
            retainBuffer(bufferID, owner: .bound(rowKey))
            releaseBuffer(bufferID, owner: .staged(uploadID))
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
            bufferID: stagedEntry.bufferID,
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
            releaseViewerDisplay(forSelectionID: nil)
        }
        if let task = entry.previewTask {
            entry.stripPublicationEpoch &+= 1
            task.cancel()
            entry.previewTask = nil
            entry.previewJobID = nil
        }
        entry.preview = nil
        entry.previewBytes = 0
        entry.token = nil

        if let prior = staged.removeValue(forKey: uploadID) {
            releaseBuffer(prior.bufferID, owner: .staged(uploadID))
        }
        if let bufferID = entry.bufferID {
            retainBuffer(bufferID, owner: .staged(uploadID))
            releaseBuffer(bufferID, owner: .bound(rowKey))
        }

        let returned = StagedEntry(
            sequence: entry.sequence,
            uploadID: uploadID,
            key: entry.key,
            binding: entry.binding,
            mediaType: entry.mediaType,
            pixelWidth: entry.pixelWidth,
            pixelHeight: entry.pixelHeight,
            bufferID: entry.bufferID,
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

    private func hasDrainingStripJob(for rowKey: RowKey) -> Bool {
        inFlightJobs.values.contains { $0.kind == .strip && $0.rowKey == rowKey }
    }

    func requestPreview(presentationID: String, session: MachineSessionKey) {
        guard let rowKey = rowKeyByPresentationID[presentationID],
              let entry = bound[rowKey],
              entry.key == session,
              entry.phase == .waiting,
              entry.preview == nil,
              entry.previewJobID == nil,
              let data = entry.data,
              let bufferID = entry.bufferID,
              let token = entry.token
        else { return }

        // If a canceled strip decode for this exact row is still draining its reservation, defer
        // the fresh request until it releases rather than double-charging or evicting this row.
        if hasDrainingStripJob(for: rowKey) {
            entry.retryStripOnDrain = true
            return
        }

        let reservation = OwnSentImageDecoder.estimatedDecodeReservation(
            data: data,
            width: entry.pixelWidth,
            height: entry.pixelHeight,
            maxSide: OwnSentImageDecoder.stripMaxPixelSize
        )
        guard makeRoom(for: reservation, protectingStaged: nil, protectingRow: rowKey) else {
            evictBoundEntry(entry)
            onChange?()
            return
        }

        entry.retryStripOnDrain = false
        let jobID = UUID()
        inFlightJobs[jobID] = InFlightJob(
            id: jobID,
            kind: .strip,
            rowKey: rowKey,
            bufferID: bufferID,
            reservedWorkspaceBytes: reservation
        )
        retainBuffer(bufferID, owner: .job(jobID))
        recordPeak()
        entry.previewJobID = jobID

        let epoch = globalEpoch
        let stripEpoch = entry.stripPublicationEpoch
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
                self?.finishPreviewJob(
                    jobID: jobID,
                    bufferID: bufferID,
                    rowKey: rowKey,
                    token: token,
                    epoch: epoch,
                    stripEpoch: stripEpoch,
                    image: decoded
                )
            }
        }
        entry.previewTask = task
    }

    /// Cancels pending strip preview decodes and invalidates their publication tokens on
    /// concealment/background/lock while keeping their buffer and workspace budget charged until
    /// the detached workers exit.
    func cancelPendingStripDecodes(session: MachineSessionKey? = nil) {
        var changed = false
        for entry in bound.values where session == nil || entry.key == session {
            let hadWork = entry.previewJobID != nil || entry.previewTask != nil || entry.retryStripOnDrain
            guard hadWork else { continue }
            entry.retryStripOnDrain = false
            entry.stripPublicationEpoch &+= 1
            entry.previewTask?.cancel()
            entry.previewTask = nil
            entry.previewJobID = nil
            changed = true
        }
        if changed { onChange?() }
    }

    private func finishPreviewJob(
        jobID: UUID,
        bufferID: UUID,
        rowKey: RowKey,
        token: UUID,
        epoch: UInt64,
        stripEpoch: UInt64,
        image: CGImage?
    ) {
        inFlightJobs.removeValue(forKey: jobID)
        releaseBuffer(bufferID, owner: .job(jobID))
        guard globalEpoch == epoch,
              let entry = bound[rowKey],
              entry.token == token,
              entry.previewJobID == jobID,
              entry.stripPublicationEpoch == stripEpoch,
              entry.phase == .waiting
        else {
            if let current = bound[rowKey],
               current.retryStripOnDrain,
               current.phase == .waiting,
               current.preview == nil,
               current.previewJobID == nil,
               !hasDrainingStripJob(for: rowKey) {
                current.retryStripOnDrain = false
                requestPreview(presentationID: current.presentationID, session: current.key)
            }
            onChange?()
            return
        }
        entry.previewJobID = nil
        entry.previewTask = nil

        guard let image else {
            failBoundEntry(entry)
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

    func loadViewerImage(
        selectionID: UUID,
        presentationID: String,
        token: UUID,
        session: MachineSessionKey
    ) async -> OwnSentImageViewerLoadResult {
        guard let rowKey = rowKeyByPresentationID[presentationID],
              let entry = bound[rowKey],
              entry.key == session,
              entry.token == token,
              let data = entry.data,
              let bufferID = entry.bufferID
        else { return .cancelled }

        if let active = activeViewer, active.rowKey == rowKey, active.token == token {
            activeViewer = ActiveViewer(
                selectionID: selectionID,
                rowKey: rowKey,
                token: token,
                image: active.image,
                bytes: active.bytes
            )
            activeViewerSelectionID = selectionID
            return .loaded(active.image)
        }

        // Supersede any prior viewer surface/task before charging the new selection.
        supersedeViewerState(for: selectionID)

        let reservation = OwnSentImageDecoder.estimatedDecodeReservation(
            data: data,
            width: entry.pixelWidth,
            height: entry.pixelHeight,
            maxSide: OwnSentImageDecoder.viewerMaxPixelSize
        )
        guard makeRoom(for: reservation, protectingStaged: nil, protectingRow: rowKey) else {
            if let existingPreview = entry.preview {
                return .loaded(existingPreview)
            }
            return .budgetRefused
        }

        let jobID = UUID()
        inFlightJobs[jobID] = InFlightJob(
            id: jobID,
            kind: .viewer,
            rowKey: rowKey,
            bufferID: bufferID,
            reservedWorkspaceBytes: reservation
        )
        retainBuffer(bufferID, owner: .job(jobID))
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
        releaseBuffer(bufferID, owner: .job(jobID))
        if viewerJobID == jobID {
            viewerJobID = nil
            viewerJobRowKey = nil
            viewerTask = nil
        }

        guard !Task.isCancelled,
              globalEpoch == epoch,
              viewerEpoch == currentViewerEpoch,
              activeViewerSelectionID == selectionID,
              let current = bound[rowKey],
              current.key == session
        else {
            onChange?()
            return .cancelled
        }

        // If a concurrent strip decode terminally failed this row while the viewer was decoding,
        // surface `.failed` instead of `.cancelled` so the open viewer never spins forever.
        if current.phase == .failed {
            onChange?()
            return .failed
        }

        guard current.token == token else {
            onChange?()
            return .cancelled
        }

        guard let decoded else {
            failBoundEntry(current)
            onChange?()
            return .failed
        }

        let actualBytes = OwnSentImageDecoder.surfaceBytes(of: decoded)
        guard makeRoom(for: actualBytes, protectingStaged: nil, protectingRow: rowKey) else {
            onChange?()
            return current.preview.map(OwnSentImageViewerLoadResult.loaded) ?? .budgetRefused
        }

        activeViewer = ActiveViewer(
            selectionID: selectionID,
            rowKey: rowKey,
            token: token,
            image: decoded,
            bytes: actualBytes
        )
        recordPeak()
        onChange?()
        return .loaded(decoded)
    }

    /// Releases viewer display state. When `forSelectionID` is provided, only releases if that
    /// exact selection still owns the viewer (so a superseded view's `onDisappear` never affects
    /// a newly selected side-viewer image). Pass `nil` for global close on background/lock/clear.
    func releaseViewerDisplay(forSelectionID selectionID: UUID? = nil) {
        if let selectionID {
            guard activeViewerSelectionID == selectionID || activeViewer?.selectionID == selectionID else {
                return
            }
            activeViewerSelectionID = nil
            viewerTask?.cancel()
            viewerTask = nil
            viewerJobID = nil
            viewerJobRowKey = nil
            let hadViewer = activeViewer != nil
            activeViewer = nil
            if hadViewer { onChange?() }
            return
        }
        let hadViewer = activeViewer != nil || viewerTask != nil || activeViewerSelectionID != nil
        viewerEpoch &+= 1
        activeViewerSelectionID = nil
        viewerTask?.cancel()
        viewerTask = nil
        viewerJobID = nil
        viewerJobRowKey = nil
        activeViewer = nil
        onViewerReleased?()
        if hadViewer { onChange?() }
    }

    private func supersedeViewerState(for selectionID: UUID) {
        activeViewerSelectionID = selectionID
        viewerTask?.cancel()
        viewerTask = nil
        viewerJobID = nil
        viewerJobRowKey = nil
        activeViewer = nil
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
            releaseBuffer(entry.bufferID, owner: .staged(id))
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

    /// Handles a validated conversation rotation on `session`, clearing only entries tied to the
    /// resolved `oldConversationID` and preserving entries already bound to `newConversationID` or
    /// to any unrelated/newer conversation.
    func handleRotation(
        session: MachineSessionKey,
        oldConversationID: String?,
        newConversationID: String?
    ) {
        guard let oldConversationID, !oldConversationID.isEmpty else { return }
        func shouldClear(_ binding: AttachedBinding) -> Bool {
            if let newConversationID, WireGuards.same(binding.harnessSessionId, newConversationID) {
                return false
            }
            return WireGuards.same(binding.harnessSessionId, oldConversationID)
        }
        var changed = false
        for (id, entry) in Array(staged) where entry.key == session && shouldClear(entry.binding) {
            staged.removeValue(forKey: id)
            releaseBuffer(entry.bufferID, owner: .staged(id))
            changed = true
        }
        for (rowKey, entry) in Array(bound) where entry.key == session && shouldClear(entry.binding) {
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
            releaseBuffer(entry.bufferID, owner: .staged(id))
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
        let hadAny = hasActiveEntries || !inFlightJobs.isEmpty || !retainedBuffers.isEmpty
        for (id, entry) in staged {
            releaseBuffer(entry.bufferID, owner: .staged(id))
        }
        staged.removeAll()
        for entry in bound.values {
            retireBoundEntry(entry)
        }
        bound.removeAll()
        rowKeyByPresentationID.removeAll()
        releaseViewerDisplay(forSelectionID: nil)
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
    /// remaining bytes belong to the protected entry or in-flight workers.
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

            var immediate: [Candidate] = []
            for entry in staged.values
            where entry.uploadID != protectingStaged && entry.encodedBytes > 0 && bufferHasOnlyEntryOwner(entry.bufferID) {
                immediate.append(.staged(entry))
            }
            for entry in bound.values where entry.rowKey != protectingRow {
                let freesNow = entry.previewBytes > 0
                    || (entry.encodedBytes > 0 && bufferHasOnlyEntryOwner(entry.bufferID))
                if freesNow { immediate.append(.bound(entry)) }
            }

            if let oldest = immediate.min(by: { $0.sequence < $1.sequence }) {
                switch oldest {
                case .staged(let entry):
                    releaseBuffer(entry.bufferID, owner: .staged(entry.uploadID))
                    entry.bufferID = nil
                    entry.data = nil
                    entry.evicted = true
                case .bound(let entry):
                    evictBoundEntry(entry)
                }
                continue
            }

            if let active = activeViewer, active.rowKey != protectingRow {
                releaseViewerDisplay(forSelectionID: nil)
                continue
            }

            return false
        }
        return true
    }

    private func failBoundEntry(_ entry: BoundEntry) {
        releaseBuffer(entry.bufferID, owner: .bound(entry.rowKey))
        if activeViewer?.rowKey == entry.rowKey {
            activeViewer = nil
        }
        if viewerJobRowKey == entry.rowKey {
            viewerTask?.cancel()
        }
        entry.retryStripOnDrain = false
        entry.stripPublicationEpoch &+= 1
        entry.previewTask?.cancel()
        entry.previewTask = nil
        entry.previewJobID = nil
        entry.bufferID = nil
        entry.data = nil
        entry.preview = nil
        entry.previewBytes = 0
        entry.token = nil
        entry.phase = .failed
    }

    private func evictBoundEntry(_ entry: BoundEntry) {
        if activeViewer?.rowKey == entry.rowKey || viewerJobRowKey == entry.rowKey {
            releaseViewerDisplay(forSelectionID: nil)
        }
        entry.retryStripOnDrain = false
        entry.stripPublicationEpoch &+= 1
        entry.previewTask?.cancel()
        entry.previewTask = nil
        entry.previewJobID = nil
        releaseBuffer(entry.bufferID, owner: .bound(entry.rowKey))
        entry.bufferID = nil
        entry.data = nil
        entry.preview = nil
        entry.previewBytes = 0
        entry.token = nil
        entry.phase = .evicted
    }

    private func retireBoundEntry(_ entry: BoundEntry) {
        rowKeyByPresentationID.removeValue(forKey: entry.presentationID)
        if activeViewer?.rowKey == entry.rowKey || viewerJobRowKey == entry.rowKey {
            releaseViewerDisplay(forSelectionID: nil)
        }
        entry.retryStripOnDrain = false
        entry.stripPublicationEpoch &+= 1
        entry.previewTask?.cancel()
        entry.previewTask = nil
        entry.previewJobID = nil
        releaseBuffer(entry.bufferID, owner: .bound(entry.rowKey))
        entry.bufferID = nil
        entry.data = nil
        entry.preview = nil
        entry.previewBytes = 0
        entry.token = nil
    }
}
