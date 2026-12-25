import CryptoKit
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Media normalization and validation for native image attachments (#1313, J12).
///
/// Follows J12: transcodes HEIC/HEIF to JPEG, downscales oversized images within bounded pixel
/// and byte budgets (at most 10 MiB, 8,192 px per side, 32,000,000 pixels total), and removes
/// location metadata before staging. Rejects anything unsupported, corrupt, empty, or still
/// above the wire limit without raising the cap.
public enum RemiImageNormalizer {
    public static let maxRawInputBytes = 64 * 1024 * 1024
    public static let maxSourceSidePixels = 32_768
    public static let maxSourceTotalPixels = 200_000_000
    public static let maxOutputSidePixels = 8_192
    public static let maxOutputTotalPixels = 32_000_000

    public enum Failure: Error, Equatable, Sendable {
        case empty
        case unsupportedFormat
        case corruptImage
        case tooLarge
        case encodeFailed

        public var userMessage: String {
            switch self {
            case .empty:
                "This image is empty. Choose a different image."
            case .unsupportedFormat:
                "Choose a PNG, JPEG, or HEIC image."
            case .corruptImage:
                "Could not read this image. Choose a different PNG, JPEG, or HEIC image."
            case .tooLarge:
                "This image is still over the 10 MiB limit after resizing. Choose a smaller image."
            case .encodeFailed:
                "Could not prepare this image for upload. Choose another image."
            }
        }
    }

    public struct Result: Sendable, Equatable {
        public let data: Data
        public let mediaType: ImageMediaType
        public let byteLength: Int
        public let digest: Data
        public let pixelWidth: Int
        public let pixelHeight: Int
        public let transformations: [String]
    }

    /// Validates and normalizes untrusted image bytes off the main actor.
    /// Never accesses filesystem metadata or embeds filenames/timestamps.
    public static func normalize(data: Data, sourceContentType: UTType? = nil) throws -> Result {
        guard !data.isEmpty else { throw Failure.empty }
        guard data.count <= maxRawInputBytes else { throw Failure.tooLarge }

        let sourceOptions: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldAllowFloat: false,
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
            throw Failure.corruptImage
        }
        let detectedType = (CGImageSourceGetType(source) as String?).flatMap(UTType.init)
        let effectiveType = detectedType ?? sourceContentType

        enum InputKind { case png, jpeg, heic }
        let inputKind: InputKind
        if let effectiveType {
            if effectiveType.conforms(to: .png) {
                inputKind = .png
            } else if effectiveType.conforms(to: .jpeg) {
                inputKind = .jpeg
            } else if effectiveType.conforms(to: .heic) || effectiveType.conforms(to: .heif) {
                inputKind = .heic
            } else {
                throw Failure.unsupportedFormat
            }
        } else {
            throw Failure.unsupportedFormat
        }

        // Single-frame images only; 0 frames indicates corrupt input and >1 frames indicates animated/multi-frame.
        let frameCount = CGImageSourceGetCount(source)
        guard frameCount >= 1 else {
            throw Failure.corruptImage
        }
        guard frameCount == 1 else {
            throw Failure.unsupportedFormat
        }

        guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, sourceOptions as CFDictionary) as? [CFString: Any],
              let rawWidth = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let rawHeight = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              rawWidth > 0, rawHeight > 0
        else {
            throw Failure.corruptImage
        }

        guard rawWidth <= maxSourceSidePixels, rawHeight <= maxSourceSidePixels else {
            throw Failure.tooLarge
        }
        let (rawPixels, overflow) = rawWidth.multipliedReportingOverflow(by: rawHeight)
        guard !overflow, rawPixels <= maxSourceTotalPixels else {
            throw Failure.tooLarge
        }

        let hasLocation = hasLocationMetadata(properties)
        let exceedsDimensions = rawWidth > maxOutputSidePixels || rawHeight > maxOutputSidePixels
            || rawPixels > maxOutputTotalPixels
        let exceedsBytes = data.count > ImageStagingLimits.imageBytes

        // Fast path: clean, verified PNG/JPEG already within every wire and decoder bound,
        // with no location metadata. Keeps exact original bytes and digest intact.
        if inputKind != .heic && !hasLocation && !exceedsDimensions && !exceedsBytes {
            let expectedMedia: ImageMediaType = inputKind == .png ? .png : .jpeg
            guard hasValidMagicBytes(data, for: expectedMedia) else {
                throw Failure.corruptImage
            }
            let decodeOptions: [CFString: Any] = [
                kCGImageSourceShouldCache: false,
                kCGImageSourceShouldCacheImmediately: false,
            ]
            guard CGImageSourceCreateImageAtIndex(source, 0, decodeOptions as CFDictionary) != nil else {
                throw Failure.corruptImage
            }
            let digest = Data(SHA256.hash(data: data))
            return Result(
                data: data,
                mediaType: expectedMedia,
                byteLength: data.count,
                digest: digest,
                pixelWidth: rawWidth,
                pixelHeight: rawHeight,
                transformations: []
            )
        }

        // Normalization path: transcode HEIC -> JPEG, strip location metadata, and/or downscale
        // within bounded pixel and byte ceilings.
        var transformations: [String] = []
        if inputKind == .heic {
            transformations.append("Converted HEIC to JPEG")
        }
        if hasLocation {
            transformations.append("Removed location metadata")
        }

        let initialMaxSide = boundedMaxSide(width: rawWidth, height: rawHeight)
        let neededDimensionScale = exceedsDimensions
        let targetIsPNG = inputKind == .png && !neededDimensionScale && !exceedsBytes

        if targetIsPNG {
            guard let image = renderBoundedImage(source: source, maxSide: initialMaxSide) else {
                throw Failure.corruptImage
            }
            if let encoded = encodeImage(image, type: .png, quality: nil),
               encoded.count <= ImageStagingLimits.imageBytes {
                return try verifyNormalizedOutput(
                    encoded,
                    expectedMedia: .png,
                    transformations: transformations
                )
            }
        }

        // JPEG encoding with bounded downscale + quality ladder (at most 6 scale steps).
        var maxSide = initialMaxSide
        var didResize = neededDimensionScale || exceedsBytes
        let qualities: [CGFloat] = [0.88, 0.78, 0.68]

        for step in 0..<6 {
            guard let image = renderBoundedImage(source: source, maxSide: maxSide) else {
                throw Failure.corruptImage
            }
            for quality in qualities {
                if let encoded = encodeImage(image, type: .jpeg, quality: quality),
                   encoded.count <= ImageStagingLimits.imageBytes {
                    if step > 0 || neededDimensionScale || exceedsBytes {
                        didResize = true
                    }
                    var notes = transformations
                    if didResize {
                        notes.append("Resized to fit 10 MiB limit")
                    }
                    return try verifyNormalizedOutput(
                        encoded,
                        expectedMedia: .jpeg,
                        transformations: notes
                    )
                }
            }
            let nextSide = Int(Double(maxSide) * 0.72)
            guard nextSide >= 256, nextSide < maxSide else { break }
            maxSide = nextSide
        }

        throw Failure.tooLarge
    }

    private static func hasLocationMetadata(_ properties: [CFString: Any]) -> Bool {
        if let gps = properties[kCGImagePropertyGPSDictionary] as? [AnyHashable: Any], !gps.isEmpty {
            return true
        }
        if let iptc = properties[kCGImagePropertyIPTCDictionary] as? [CFString: Any] {
            let locationKeys: [CFString] = [
                kCGImagePropertyIPTCCity,
                kCGImagePropertyIPTCSubLocation,
                kCGImagePropertyIPTCProvinceState,
                kCGImagePropertyIPTCCountryPrimaryLocationName,
                kCGImagePropertyIPTCCountryPrimaryLocationCode,
            ]
            if locationKeys.contains(where: { iptc[$0] != nil }) {
                return true
            }
        }
        return false
    }

    private static func boundedMaxSide(width: Int, height: Int) -> Int {
        var scale = 1.0
        let longest = Double(max(width, height))
        if longest > Double(maxOutputSidePixels) {
            scale = min(scale, Double(maxOutputSidePixels) / longest)
        }
        let total = Double(width) * Double(height)
        if total > Double(maxOutputTotalPixels) {
            scale = min(scale, (Double(maxOutputTotalPixels) / total).squareRoot())
        }
        return max(1, Int((longest * scale).rounded(.down)))
    }

    private static func renderBoundedImage(source: CGImageSource, maxSide: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: false,
            kCGImageSourceThumbnailMaxPixelSize: maxSide,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    private static func encodeImage(_ image: CGImage, type: UTType, quality: CGFloat?) -> Data? {
        let buffer = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            buffer as CFMutableData,
            type.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        // A CGImage holds pure pixel data with no EXIF/GPS/TIFF/IPTC dictionaries; encoding
        // directly without metadata properties guarantees no location metadata survives.
        var destinationOptions: [CFString: Any] = [:]
        if let quality {
            destinationOptions[kCGImageDestinationLossyCompressionQuality] = quality
        }
        CGImageDestinationAddImage(
            destination,
            image,
            destinationOptions.isEmpty ? nil : destinationOptions as CFDictionary
        )
        guard CGImageDestinationFinalize(destination) else { return nil }
        return buffer as Data
    }

    private static func verifyNormalizedOutput(
        _ data: Data,
        expectedMedia: ImageMediaType,
        transformations: [String]
    ) throws -> Result {
        guard (1...ImageStagingLimits.imageBytes).contains(data.count) else {
            throw data.isEmpty ? Failure.encodeFailed : Failure.tooLarge
        }
        guard hasValidMagicBytes(data, for: expectedMedia) else {
            throw Failure.encodeFailed
        }
        let options: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(data as CFData, options as CFDictionary),
              CGImageSourceGetCount(source) == 1,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, options as CFDictionary) as? [CFString: Any],
              let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              width > 0, height > 0,
              width <= maxOutputSidePixels, height <= maxOutputSidePixels,
              width * height <= maxOutputTotalPixels,
              !hasLocationMetadata(properties)
        else {
            throw Failure.encodeFailed
        }
        let digest = Data(SHA256.hash(data: data))
        return Result(
            data: data,
            mediaType: expectedMedia,
            byteLength: data.count,
            digest: digest,
            pixelWidth: width,
            pixelHeight: height,
            transformations: transformations
        )
    }

    private static func hasValidMagicBytes(_ data: Data, for mediaType: ImageMediaType) -> Bool {
        switch mediaType {
        case .png:
            let signature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
            return data.count >= signature.count && data.prefix(signature.count).elementsEqual(signature)
        case .jpeg:
            return data.count >= 3 && data[data.startIndex] == 0xFF
                && data[data.index(after: data.startIndex)] == 0xD8
                && data[data.index(data.startIndex, offsetBy: 2)] == 0xFF
        }
    }
}

/// Observable per-session image attachment state hosted by `MachineStore` (#1313).
///
/// Tracks staging, explicit Add to draft, expiry, separate Send submission and uncertainty
/// without ever holding raw image bytes, filesystem paths, filenames or digests.
public struct ImageAttachmentState: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case idle
        case preparing
        case uploading(sentBytes: Int, totalBytes: Int)
        case checking
        case cancelling
        case staged(expiry: String)
        case inserting(expiry: String)
        /// Host reported one literal reference write without Enter. Does not prove Claude read image bytes.
        case inserted(expiry: String)
        case insertedExpired(expiry: String)
        case sendSubmitting(expiry: String)
        case sendRequested(expiry: String)
        case sendUncertain(expiry: String)
        case refused(message: String, canRetry: Bool)
        case insertionRefused(message: String, expiry: String, canRetry: Bool)
        case uncertain(message: String, expiry: String?)
        case expired(message: String)
        case cancelled
    }

    public let phase: Phase
    public let mediaType: ImageMediaType?
    public let byteLength: Int?
    public let transformations: [String]
    /// True whenever a reference may already exist in Claude's terminal draft, requiring explicit
    /// user acknowledgement before clearing this status.
    public let requiresClearConfirmation: Bool
    /// An image that a message was to take along and that cannot go out any more. It stays on the draft,
    /// also when the session is reached the older way by now, and holds the text back until a person
    /// removes it.
    public let holdsText: Bool

    public static let idle = ImageAttachmentState(
        phase: .idle,
        mediaType: nil,
        byteLength: nil,
        transformations: [],
        requiresClearConfirmation: false
    )

    public init(
        phase: Phase,
        mediaType: ImageMediaType? = nil,
        byteLength: Int? = nil,
        transformations: [String] = [],
        requiresClearConfirmation: Bool = false,
        holdsText: Bool = false
    ) {
        self.phase = phase
        self.mediaType = mediaType
        self.byteLength = byteLength
        self.transformations = transformations
        self.requiresClearConfirmation = requiresClearConfirmation
        self.holdsText = holdsText
    }

    /// True while a transfer, insertion or send submission is actively in flight.
    public var isInFlight: Bool {
        switch phase {
        case .preparing, .uploading, .checking, .cancelling, .inserting, .sendSubmitting:
            true
        default:
            false
        }
    }

    /// True only when a confirmed, unexpired draft reference exists and has not been claimed for Send.
    public var canSendImageOnly: Bool {
        if case .inserted = phase { return true }
        return false
    }

    /// True when the user can choose a new image without first cancelling or clearing a possible reference.
    public var canStartNewSelection: Bool {
        switch phase {
        case .idle, .cancelled, .expired, .refused:
            true
        case .staged, .insertionRefused:
            !requiresClearConfirmation
        default:
            false
        }
    }

    /// Original host expiry timestamp, when known. Never fabricated.
    public var expiresAt: String? {
        switch phase {
        case .staged(let expiry), .inserting(let expiry), .inserted(let expiry),
             .insertedExpired(let expiry), .sendSubmitting(let expiry),
             .sendRequested(let expiry), .sendUncertain(let expiry),
             .insertionRefused(_, let expiry, _):
            expiry
        case .uncertain(_, let expiry):
            expiry
        default:
            nil
        }
    }
}

/// Owns the installation directory lease, Keychain witness store and lazily-opened
/// `ImageInstallationOwner` so descriptors close cleanly on lock/background and maintenance
/// compaction can run without leaking or regenerating installation authority (#1313).
final class ImageAttachmentStorageHandle {
    let lease: ImageDirectoryLease
    let keys: ImageInstallationKeyStore
    private var owner: ImageInstallationOwner?
    /// Uncertain-insertion record IDs explicitly acknowledged via confirmed Clear Status during
    /// this app run only. Never persisted; durable `.insertionUncertain` records stay in the
    /// journal so replay stays blocked and a future relaunch restores `.uncertain` again (#1313).
    var acknowledgedUncertainInsertionIDs: Set<UUID> = []

    init(lease: ImageDirectoryLease, keys: ImageInstallationKeyStore) {
        self.lease = lease
        self.keys = keys
    }

    /// Opens the production private directory under Application Support and resolves the app-only
    /// Keychain access group (or N2 Mac Debug fixture namespace). Fails closed if unavailable.
    static func openProduction() throws -> ImageAttachmentStorageHandle {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            throw ImageInstallationOwner.Failure.recoveryRequired
        }
        let parent = base.appendingPathComponent("Remi", isDirectory: true)
        let rootName = "image-transfers"
        let root = parent.appendingPathComponent(rootName, isDirectory: true)
        try FileManager.default.createDirectory(
            at: parent, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.createDirectory(
            at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let parentFD = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        let rootFD = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW)
        guard parentFD >= 0, rootFD >= 0 else {
            if parentFD >= 0 { close(parentFD) }
            if rootFD >= 0 { close(rootFD) }
            throw ImageInstallationOwner.Failure.recoveryRequired
        }
        defer { close(parentFD); close(rootFD) }
        let lease = try ImageDirectoryLease(parent: parentFD, rootName: rootName, directory: rootFD)
        let config = try ImageInstallationKeyStore.resolvedConfiguration()
        let keys = ImageInstallationKeyStore(
            lease: lease,
            accessGroup: config.accessGroup,
            service: config.service,
            account: config.account
        )
        return ImageAttachmentStorageHandle(lease: lease, keys: keys)
    }

    func activeOwner() throws -> ImageInstallationOwner {
        if let owner, !owner.journal.retired {
            return owner
        }
        owner = nil
        let opened = try ImageInstallationOwner.open(lease: lease, keys: keys)
        try reconcileOrphanedLocalCopy(in: opened)
        owner = opened
        return opened
    }

    func closeOwner() {
        owner = nil
    }

    /// Releases the active owner so maintenance can claim the lease, runs the maintenance closure,
    /// and leaves the handle ready for fresh open on next explicit user action.
    func compactNoInsertion(recordID: UUID, confirmed: Bool) throws {
        owner = nil
        try ImageInstallationOwner.compactNoInsertion(lease: lease, keys: keys, recordID: recordID, confirmed: confirmed)
    }

    func confirmRemoteCancellation(recordID: UUID) throws {
        owner = nil
        try ImageInstallationOwner.confirmRemoteCancellation(lease: lease, keys: keys, recordID: recordID)
    }

    func compactConfirmedInsertion(recordID: UUID, confirmed: Bool) throws {
        owner = nil
        try ImageInstallationOwner.compactConfirmedInsertion(lease: lease, keys: keys, recordID: recordID, confirmed: confirmed)
    }

    /// On restart, clean up orphaned local snapshot files whose transfer never started or whose
    /// socket died. Never revives transfer/insertion authority and never removes `.insertionUncertain`.
    private func reconcileOrphanedLocalCopy(in opened: ImageInstallationOwner) throws {
        guard let localID = opened.journal.snapshot.localSnapshotID,
              let record = opened.journal.snapshot.records.first(where: { $0.id == localID })
        else { return }
        switch record.exposure {
        case .copyOrphaned, .preparedOrphaned, .partialOrphaned, .stagingOrphaned:
            try opened.snapshots.abandon(id: localID, confirmed: true)
        default:
            break
        }
    }
}

/// Single-use live admission token captured before OS image provider access (#1313).
/// Retired synchronously on background, lock, disconnect, binding rotation or leave so an
/// in-flight photo/file/paste load can never stage onto a replacement binding or after pause.
public struct ImageAttachmentAdmissionToken: Sendable, Equatable, Hashable {
    public let id: UUID

    public init(id: UUID = UUID()) {
        self.id = id
    }
}

public enum ImageAttachmentAdmissionResult: Sendable, Equatable {
    case admitted(ImageAttachmentAdmissionToken)
    case blocked(String)
}

@MainActor
final class ActiveImageAttachmentAdmission {
    let token: ImageAttachmentAdmissionToken
    let key: MachineSessionKey
    let endpoint: MachineEndpoint
    let generation: UUID
    let binding: AttachedBinding
    let admission: ImageAdmission
    let machineKey: Data
    var providerTask: Task<Void, Never>?
    var claimed = false
    var cancelled = false

    init(
        token: ImageAttachmentAdmissionToken,
        key: MachineSessionKey,
        endpoint: MachineEndpoint,
        generation: UUID,
        binding: AttachedBinding,
        admission: ImageAdmission,
        machineKey: Data
    ) {
        self.token = token
        self.key = key
        self.endpoint = endpoint
        self.generation = generation
        self.binding = binding
        self.admission = admission
        self.machineKey = machineKey
    }

    func cancel() {
        cancelled = true
        providerTask?.cancel()
        providerTask = nil
    }
}

/// Active per-session transfer and draft-send tracking owned by `MachineStore` (#1313).
@MainActor
final class SessionImageAttachmentRuntime {
    let id = UUID()
    let key: MachineSessionKey
    let endpoint: MachineEndpoint
    let generation: UUID
    let admission: ImageAdmission
    let binding: AttachedBinding
    let machineKey: Data
    /// The image goes out in a composer request (ADR 0053). Otherwise it is written into Claude's
    /// draft and sent by a separate message, as an older daemon takes it.
    let goesWithMessage: Bool
    var recordID: UUID?
    var transfer: ImageTransferOwner?
    var task: Task<Void, Never>?
    var expiryTask: Task<Void, Never>?
    var sendClaimed = false
    /// The refused message whose row keeps this image, and its chip, while the draft is a newer one.
    var setAside: (messageID: String, state: ImageAttachmentState)?
    var sendMessageID: String?
    var sendOrigin: OutgoingOrigin?
    var sendPermit: ImageEffectTicket?
    var remoteCleanupPending = false

    init(
        key: MachineSessionKey,
        endpoint: MachineEndpoint,
        generation: UUID,
        admission: ImageAdmission,
        binding: AttachedBinding,
        machineKey: Data,
        goesWithMessage: Bool
    ) {
        self.key = key
        self.endpoint = endpoint
        self.generation = generation
        self.admission = admission
        self.binding = binding
        self.machineKey = machineKey
        self.goesWithMessage = goesWithMessage
    }

    func cancelTasks() {
        task?.cancel()
        task = nil
        expiryTask?.cancel()
        expiryTask = nil
    }
}

extension MachineStore {
    struct ImageRoute {
        let key: MachineSessionKey
        let endpoint: MachineEndpoint
        let generation: UUID
        let connection: RemiConnection
        let binding: AttachedBinding
        let admission: ImageAdmission
        let machineKey: Data
        let goesWithMessage: Bool
    }

    enum ImageRouteResult {
        case ready(ImageRoute)
        case blocked(String)
    }

    // MARK: Admission & Availability

    /// Current observable image attachment state for a session.
    public func imageAttachment(machineID: String, sessionID: String) -> ImageAttachmentState {
        imageAttachments[sessionKey(machineID: machineID, sessionID: sessionID)] ?? .idle
    }

    /// Why image attachment cannot be used for this session right now, or nil when admitted. A session
    /// of the composer contract needs `composer.attachments` on a signed direct WSS or relay
    /// connection. An older one needs exact signed direct WSS child admission, the
    /// `native_image_ingress` + `image_staging` + `image_insertion` echoes and a Claude binding.
    public func imageAttachmentBlock(machineID: String, sessionID: String) -> String? {
        if case .blocked(let reason) = imageRoute(machineID: machineID, sessionID: sessionID) {
            return reason
        }
        return nil
    }

    /// True only when a confirmed, unexpired image reference is in the draft, no prompt is up,
    /// the original socket/admission/binding still holds, and Send has not yet been claimed.
    public func canSendImageOnlyDraft(machineID: String, sessionID: String) -> Bool {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let state = imageAttachments[key], state.canSendImageOnly,
              let runtime = imageAttachmentRuntimes[key], !runtime.sendClaimed,
              let expiry = state.expiresAt,
              let expiryDate = WireTimestamp.date(from: expiry),
              Date() < expiryDate,
              !sessionHasWaitingQuestions(machineID: machineID, sessionID: sessionID),
              case .ready(let route) = imageRoute(machineID: machineID, sessionID: sessionID),
              route.endpoint == runtime.endpoint,
              route.generation == runtime.generation,
              route.binding == runtime.binding,
              holds(runtime.admission)
        else { return false }
        return true
    }

    private func sessionHasWaitingQuestions(machineID: String, sessionID: String) -> Bool {
        guard let machine = machine(withIdentifier: machineID) else { return false }
        return machine.questions.contains { $0.sessionId == sessionID }
    }

    func imageRoute(machineID: String, sessionID: String) -> ImageRouteResult {
        guard let machine = machine(withIdentifier: machineID), machine.status == .connected else {
            return .blocked("Connect to this machine to attach images.")
        }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let route = routeBySession[key],
              let connection = connections[route],
              let generation = connectionGenerations[route]
        else {
            return .blocked("This session is not connected.")
        }
        guard let hello = helloAcksByEndpoint[route], hello.generation == generation else {
            return .blocked("This session has not finished connecting yet. Try again in a moment.")
        }
        switch composerPath(for: key, machine: machine) {
        case .wait: return .blocked("This session has not finished connecting yet. Try again in a moment.")
        case .unified:
            return composerImageRoute(key: key, machine: machine, endpoint: route, connection: connection,
                                      authorityKey: hello.authorityKey)
        case .legacy: break
        }
        if let reason = paneTransportPolicy.reason(for: route, needs: .imageStaging) {
            return .blocked(reason)
        }
        if let reason = paneTransportPolicy.reason(for: route, needs: .imageInsertion) {
            return .blocked(reason)
        }
        guard let binding = attachedBinding(of: machine, sessionID: sessionID) else {
            return .blocked("This session has not reported its conversation yet. Try again in a moment.")
        }
        guard LegacyComposer.insertsImages(binding.harness.rawValue) else {
            return .blocked("Image attachments are available only for Claude sessions.")
        }
        guard let ackSessionID = hello.sessionId, WireGuards.same(ackSessionID, sessionID) else {
            return .blocked("This session route does not match the selected session.")
        }
        if let helloHarness = hello.harness, !LegacyComposer.insertsImages(helloHarness) {
            return .blocked("Image attachments are available only for Claude sessions.")
        }
        if let helloHarnessSessionID = hello.harnessSessionId,
           !WireGuards.same(helloHarnessSessionID, binding.harnessSessionId) {
            return .blocked("This session is still syncing its conversation. Try again in a moment.")
        }
        let requiredCapabilities = [
            HubCapability.imageStaging.rawValue,
            HubCapability.imageInsertion.rawValue,
            PaneTransportPolicy.nativeImageIngressCapability,
        ]
        if let message = HubSupport.check(hello.ack, needs: requiredCapabilities).message {
            return .blocked(message)
        }
        switch secureDirectAdmission(machineID: machine.id, sessionID: sessionID) {
        case .failure(let ineligibility):
            return .blocked(ineligibility.unavailableMessage)
        case .success(let admission):
            guard let authorityKey = hello.authorityKey, authorityKey == admission.machinePublicKey else {
                return .blocked(SecureDirectIneligibility.keyMismatch.unavailableMessage)
            }
            return .ready(ImageRoute(
                key: key,
                endpoint: route,
                generation: generation,
                connection: connection,
                binding: binding,
                admission: .direct(admission),
                machineKey: authorityKey,
                goesWithMessage: false
            ))
        }
    }

    // MARK: Explicit Stage Action

    /// Captures a live, revocable admission token BEFORE accessing PhotosPicker, Files, or Pasteboard.
    /// Any disconnect, binding rotation, session leave, or background/lock cancels the token and its
    /// registered provider load task synchronously.
    public func beginImageSelection(machineID: String, sessionID: String) -> ImageAttachmentAdmissionResult {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if let existing = imageAttachments[key], !existing.canStartNewSelection {
            return .blocked("Finish or clear the current image attachment before starting another.")
        }
        switch imageRoute(machineID: machineID, sessionID: sessionID) {
        case .blocked(let reason):
            return .blocked(reason)
        case .ready(let route):
            cancelActiveImageAdmissions { $0 == key }
            let token = ImageAttachmentAdmissionToken()
            activeImageAdmissions[token.id] = ActiveImageAttachmentAdmission(
                token: token,
                key: key,
                endpoint: route.endpoint,
                generation: route.generation,
                binding: route.binding,
                admission: route.admission,
                machineKey: route.machineKey
            )
            return .admitted(token)
        }
    }

    /// Associates an async OS provider load task with a live admission token so retirement cancels it.
    public func registerImageProviderTask(_ task: Task<Void, Never>, for token: ImageAttachmentAdmissionToken) {
        guard let active = activeImageAdmissions[token.id], !active.cancelled, !active.claimed else {
            task.cancel()
            return
        }
        active.providerTask?.cancel()
        active.providerTask = task
    }

    /// Releases an unused admission token (for example, on picker error or view disappear).
    public func releaseImageAdmission(_ token: ImageAttachmentAdmissionToken) {
        activeImageAdmissions.removeValue(forKey: token.id)?.cancel()
    }

    func cancelActiveImageAdmissions(where predicate: (MachineSessionKey) -> Bool) {
        for (id, active) in Array(activeImageAdmissions) where predicate(active.key) {
            activeImageAdmissions.removeValue(forKey: id)?.cancel()
        }
    }

    /// Validates, normalizes (J12), copies into iOS-protected private storage and stages an image
    /// using the exact live admission token acquired before OS provider access. Never uploads onto a
    /// replacement binding or after background/lock retirement.
    public func stageImage(
        admissionToken: ImageAttachmentAdmissionToken,
        data: Data,
        sourceContentType: UTType? = nil
    ) async {
        guard let active = activeImageAdmissions[admissionToken.id],
              !active.cancelled,
              !active.claimed
        else { return }
        let key = active.key
        if let existing = imageAttachments[key], !existing.canStartNewSelection {
            activeImageAdmissions.removeValue(forKey: admissionToken.id)?.cancel()
            return
        }
        guard case .ready(let preCleanupRoute) = imageRoute(machineID: key.machineID, sessionID: key.sessionID),
              preCleanupRoute.endpoint == active.endpoint,
              preCleanupRoute.generation == active.generation,
              preCleanupRoute.binding == active.binding,
              preCleanupRoute.machineKey == active.machineKey,
              holds(active.admission)
        else {
            activeImageAdmissions.removeValue(forKey: admissionToken.id)?.cancel()
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: "The session changed before upload began. Choose the image again.", canRetry: true)
            )
            return
        }

        // Claim the picker token once while keeping it registered through the cleanup await
        // so background/lock, disconnect, or rebind retires it before upload can begin.
        active.claimed = true
        drafts[key].touch()
        // An image that waits on a row gives way only to one that can be sent.
        var normalizeTask: Task<RemiImageNormalizer.Result, Error>?
        if imageAttachmentRuntimes.values.contains(where: { $0.setAside != nil }) {
            imageAttachments[key] = ImageAttachmentState(phase: .preparing)
            let task = Self.normalize(data, sourceContentType)
            normalizeTask = task
            let result = await task.result
            guard activeImageAdmissions[admissionToken.id] === active, !active.cancelled else {
                if case .preparing? = imageAttachments[key]?.phase { imageAttachments[key] = ImageAttachmentState(phase: .cancelled) }
                return
            }
            imageAttachments[key] = .idle
            if case .failure(let error) = result {
                activeImageAdmissions.removeValue(forKey: admissionToken.id)?.cancel()
                imageAttachments[key] = Self.refused(error)
                return
            }
        }
        await dismissedImageRelease?.value
        await releaseSetAsideComposerImages()
        await cleanupSettledRuntime(for: key, confirmClearPossibleReference: false)

        // Require the exact same uncancelled token after cleanup, revalidate route and admission,
        // then consume the token and install the runtime synchronously without another suspension.
        guard let stillActive = activeImageAdmissions[admissionToken.id],
              stillActive === active,
              !stillActive.cancelled
        else { return }
        if let existing = imageAttachments[key], !existing.canStartNewSelection {
            activeImageAdmissions.removeValue(forKey: admissionToken.id)?.cancel()
            return
        }
        guard case .ready(let currentRoute) = imageRoute(machineID: key.machineID, sessionID: key.sessionID),
              currentRoute.endpoint == active.endpoint,
              currentRoute.generation == active.generation,
              currentRoute.binding == active.binding,
              currentRoute.machineKey == active.machineKey,
              holds(active.admission)
        else {
            activeImageAdmissions.removeValue(forKey: admissionToken.id)?.cancel()
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: "The session changed before upload began. Choose the image again.", canRetry: true)
            )
            return
        }

        _ = activeImageAdmissions.removeValue(forKey: admissionToken.id)
        let stageTask = installImageStage(
            key: key,
            initialRoute: currentRoute,
            normalizeTask: normalizeTask ?? Self.normalize(data, sourceContentType)
        )
        await stageTask.value
    }

    /// Validates, normalizes (J12), copies into iOS-protected private storage and stages an image
    /// on the session's exact admitted connection. Never inserts into draft or sends a turn.
    public func stageImage(
        machineID: String,
        sessionID: String,
        data: Data,
        sourceContentType: UTType? = nil
    ) async {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if let existing = imageAttachments[key], !existing.canStartNewSelection {
            return
        }
        switch beginImageSelection(machineID: machineID, sessionID: sessionID) {
        case .blocked(let reason):
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: reason, canRetry: false)
            )
            return
        case .admitted(let token):
            await stageImage(admissionToken: token, data: data, sourceContentType: sourceContentType)
        }
    }

    private static func normalize(_ data: Data, _ sourceContentType: UTType?) -> Task<RemiImageNormalizer.Result, Error> {
        Task.detached(priority: .userInitiated) {
            try RemiImageNormalizer.normalize(data: data, sourceContentType: sourceContentType)
        }
    }

    private static func refused(_ error: Error) -> ImageAttachmentState {
        let message = (error as? RemiImageNormalizer.Failure)?.userMessage ?? "Could not prepare this image. Choose another image."
        return ImageAttachmentState(phase: .refused(message: message, canRetry: true))
    }

    private func installImageStage(
        key: MachineSessionKey,
        initialRoute: ImageRoute,
        normalizeTask: Task<RemiImageNormalizer.Result, Error>
    ) -> Task<Void, Never> {
        if let previous = imageAttachmentRuntimes[key] {
            discardStagedOwnImage(uploadID: previous.id)
        }
        let runtime = SessionImageAttachmentRuntime(
            key: key,
            endpoint: initialRoute.endpoint,
            generation: initialRoute.generation,
            admission: initialRoute.admission,
            binding: initialRoute.binding,
            machineKey: initialRoute.machineKey,
            goesWithMessage: initialRoute.goesWithMessage
        )
        imageAttachmentRuntimes[key] = runtime
        imageAttachments[key] = ImageAttachmentState(phase: .preparing)

        let stageTask: Task<Void, Never> = Task { [weak self] in
            await self?.runImageStage(
                runtime: runtime,
                initialRoute: initialRoute,
                normalizeTask: normalizeTask
            )
        }
        runtime.task = stageTask
        return stageTask
    }

    private func runImageStage(
        runtime: SessionImageAttachmentRuntime,
        initialRoute: ImageRoute,
        normalizeTask: Task<RemiImageNormalizer.Result, Error>
    ) async {
        let key = runtime.key
        let normalized: RemiImageNormalizer.Result
        do {
            normalized = try await withTaskCancellationHandler {
                try await normalizeTask.value
            } onCancel: {
                normalizeTask.cancel()
            }
        } catch is CancellationError {
            guard imageAttachmentRuntimes[key] === runtime else { return }
            imageAttachments[key] = ImageAttachmentState(phase: .cancelled)
            return
        } catch {
            guard imageAttachmentRuntimes[key] === runtime else { return }
            imageAttachments[key] = Self.refused(error)
            return
        }

        guard !Task.isCancelled, imageAttachmentRuntimes[key] === runtime else { return }

        // Re-check exact route, generation, binding and N1 admission after async normalization.
        guard case .ready(let currentRoute) = imageRoute(machineID: key.machineID, sessionID: key.sessionID),
              currentRoute.endpoint == initialRoute.endpoint,
              currentRoute.generation == initialRoute.generation,
              currentRoute.binding == initialRoute.binding,
              holds(initialRoute.admission)
        else {
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: "The session changed before upload began. Choose the image again.", canRetry: true),
                mediaType: normalized.mediaType,
                byteLength: normalized.byteLength,
                transformations: normalized.transformations
            )
            return
        }

        // Prepare durable journal entry and iOS-protected private snapshot copy.
        let handle: ImageAttachmentStorageHandle
        let installation: ImageInstallationOwner
        do {
            handle = try resolvedImageStorageHandle()
            installation = try handle.activeOwner()
        } catch {
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: "Secure image storage is unavailable right now. Unlock this device and try again.", canRetry: false),
                mediaType: normalized.mediaType,
                byteLength: normalized.byteLength,
                transformations: normalized.transformations
            )
            return
        }

        let recordID: UUID
        let beginMessage: ImageUploadBegin
        do {
            let id = try installation.journal.reserveCopy()
            recordID = id
            runtime.recordID = id
            do {
                let copy = try installation.snapshots.capture(id: id, data: normalized.data)
                guard copy.byteCount == normalized.byteLength, copy.digest == normalized.digest else {
                    try? installation.snapshots.abandon(id: id, confirmed: true)
                    throw ImageSnapshotCopy.Failure.io
                }
                let fingerprint = try installation.fingerprint(
                    machineKey: currentRoute.machineKey,
                    sessionID: key.sessionID,
                    binding: currentRoute.binding,
                    imageDigest: copy.digest
                )
                try installation.journal.finishCopy(id, fingerprint: fingerprint)
                let header = WireHeader(
                    id: UUID().uuidString.lowercased(),
                    timestamp: WireTimestamp.string(),
                    sessionId: key.sessionID
                )
                beginMessage = ImageUploadBegin(
                    header: header,
                    binding: currentRoute.binding,
                    mediaType: normalized.mediaType,
                    byteLength: copy.byteCount,
                    digest: WireGuards.encodeBase64URL(copy.digest)
                )
            } catch let ledgerError as ImageRecoveryLedger.Failure {
                try? installation.snapshots.abandon(id: id, confirmed: true)
                runtime.recordID = nil
                if ledgerError == .sameImageInsertionUncertain {
                    let scope = ImageRecoveryScope(machineKey: currentRoute.machineKey, binding: currentRoute.binding)
                    let liveIDs = liveImageRuntimeRecordIDs
                    for record in installation.journal.snapshot.records where !liveIDs.contains(record.id) {
                        if case .insertionUncertain = record.exposure,
                           let fp = record.fingerprint,
                           installation.matchesScope(fp, machineKey: scope.machineKey, sessionID: key.sessionID, binding: scope.binding) {
                            retiredImageCleanupRecordIDs[key, default: []].insert(record.id)
                        }
                    }
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: runtime.goesWithMessage
                                ? "This image may already have reached the session. Check it, and choose another image to send one."
                                : "This image may already be in your draft from an earlier attempt. Check the session before uploading it again.",
                            expiry: nil
                        ),
                        mediaType: normalized.mediaType,
                        byteLength: normalized.byteLength,
                        transformations: normalized.transformations,
                        requiresClearConfirmation: !runtime.goesWithMessage
                    )
                    return
                }
                if ledgerError == .sameImageAlreadyInserted {
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .refused(
                            message: "This image was already added to the draft. Send it or clear the earlier status first.",
                            canRetry: false
                        ),
                        mediaType: normalized.mediaType,
                        byteLength: normalized.byteLength,
                        transformations: normalized.transformations
                    )
                    return
                }
                throw ledgerError
            } catch {
                try? installation.snapshots.abandon(id: id, confirmed: true)
                runtime.recordID = nil
                throw error
            }
        } catch {
            if let ledgerError = error as? ImageRecoveryLedger.Failure,
               ledgerError == .stagedActionOutstanding {
                let liveIDs = liveImageRuntimeRecordIDs
                captureBlockingRecoveryRecords(from: installation, for: key, excluding: liveIDs, handle: handle)
                let blockingExpiry = installation.journal.snapshot.records.compactMap { record -> String? in
                    guard !liveIDs.contains(record.id) else { return nil }
                    if case .stagedOrphaned(let exp) = record.exposure {
                        return exp
                    }
                    return nil
                }.first
                if let blockingExpiry {
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: "An earlier staged image must be cleared before uploading a new image.",
                            expiry: blockingExpiry
                        ),
                        mediaType: normalized.mediaType,
                        byteLength: normalized.byteLength,
                        transformations: normalized.transformations,
                        requiresClearConfirmation: false
                    )
                } else {
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .refused(
                            message: "Finish or clear the current image attachment before starting another.",
                            canRetry: true
                        ),
                        mediaType: normalized.mediaType,
                        byteLength: normalized.byteLength,
                        transformations: normalized.transformations,
                        requiresClearConfirmation: false
                    )
                }
                return
            }
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: Self.storageFailureMessage(for: error), canRetry: true),
                mediaType: normalized.mediaType,
                byteLength: normalized.byteLength,
                transformations: normalized.transformations
            )
            return
        }

        let owner: ImageTransferOwner
        do {
            owner = try ImageTransferOwner(
                installation: installation,
                connection: currentRoute.connection,
                recordID: recordID,
                begin: beginMessage,
                machineKey: currentRoute.machineKey,
                now: ProcessInfo.processInfo.systemUptime
            )
        } catch {
            try? installation.snapshots.abandon(id: recordID, confirmed: true)
            runtime.recordID = nil
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: "Could not start the image upload. Choose the image again.", canRetry: true),
                mediaType: normalized.mediaType,
                byteLength: normalized.byteLength,
                transformations: normalized.transformations
            )
            return
        }

        runtime.transfer = owner
        imageAttachments[key] = ImageAttachmentState(
            phase: .uploading(sentBytes: 0, totalBytes: normalized.byteLength),
            mediaType: normalized.mediaType,
            byteLength: normalized.byteLength,
            transformations: normalized.transformations
        )

        await owner.stage { [weak self] sentBytes, totalBytes in
            guard let self, self.imageAttachmentRuntimes[key] === runtime else { return }
            if sentBytes >= totalBytes {
                self.imageAttachments[key] = ImageAttachmentState(
                    phase: .checking,
                    mediaType: normalized.mediaType,
                    byteLength: normalized.byteLength,
                    transformations: normalized.transformations
                )
            } else {
                self.imageAttachments[key] = ImageAttachmentState(
                    phase: .uploading(sentBytes: sentBytes, totalBytes: totalBytes),
                    mediaType: normalized.mediaType,
                    byteLength: normalized.byteLength,
                    transformations: normalized.transformations
                )
            }
        }

        guard imageAttachmentRuntimes[key] === runtime else { return }
        if runtime.goesWithMessage, holds(runtime.admission) {
            switch owner.state {
            case .staged, .stagedCleanupPending:
                offerStagedOwnImage(uploadID: runtime.id, key: key, binding: runtime.binding, normalized: normalized)
            default:
                break
            }
        }
        await applyTransferState(
            owner.state,
            runtime: runtime,
            mediaType: normalized.mediaType,
            byteLength: normalized.byteLength,
            transformations: normalized.transformations
        )
    }

    // MARK: Explicit Add to Draft Action

    /// Explicitly inserts the staged image reference into Claude's draft without Enter.
    public func addStagedImageToDraft(machineID: String, sessionID: String) async {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let runtime = imageAttachmentRuntimes[key], !runtime.goesWithMessage,
              let owner = runtime.transfer,
              let current = imageAttachments[key],
              case .staged(let expiry) = current.phase
        else { return }

        if let expiryDate = WireTimestamp.date(from: expiry), Date() >= expiryDate {
            expireImageAttachment(for: key, runtime: runtime)
            return
        }

        guard case .ready(let route) = imageRoute(machineID: machineID, sessionID: sessionID),
              route.endpoint == runtime.endpoint,
              route.generation == runtime.generation,
              route.binding == runtime.binding,
              holds(runtime.admission)
        else {
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: "The session changed. Upload this image again to add it to a draft.",
                    expiry: expiry
                ),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: false
            )
            return
        }

        imageAttachments[key] = ImageAttachmentState(
            phase: .inserting(expiry: expiry),
            mediaType: current.mediaType,
            byteLength: current.byteLength,
            transformations: current.transformations,
            requiresClearConfirmation: true
        )

        let insertTask = Task { @MainActor [weak self] in
            await owner.insertIntoDraft()
            guard let self, self.imageAttachmentRuntimes[key] === runtime else { return }
            await self.applyTransferState(
                owner.state,
                runtime: runtime,
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations
            )
        }
        runtime.task = insertTask
        await insertTask.value
    }

    // MARK: Cancel & Dismiss Actions

    /// Takes the image off the draft: an upload is stopped, and anything else is cleared.
    public func removeImageFromDraft(machineID: String, sessionID: String) async {
        if imageAttachment(machineID: machineID, sessionID: sessionID).isInFlight {
            await cancelImageAttachment(machineID: machineID, sessionID: sessionID)
        } else {
            await dismissImageAttachment(machineID: machineID, sessionID: sessionID)
        }
    }

    /// Cancels an active upload or preparation.
    public func cancelImageAttachment(machineID: String, sessionID: String) async {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        if case .preparing? = imageAttachments[key]?.phase, imageAttachmentRuntimes[key].map({ $0.setAside != nil }) != false {
            // Still being checked (`stageImage`), so there is no upload of it yet.
            drafts[key].touch()
            cancelActiveImageAdmissions { $0 == key }
            imageAttachments[key] = ImageAttachmentState(phase: .cancelled)
            return
        }
        guard let runtime = imageAttachmentRuntimes[key],
              let current = imageAttachments[key],
              current.isInFlight, !runtime.sendClaimed || !runtime.goesWithMessage
        else { return }
        drafts[key].touch()
        discardStagedOwnImage(uploadID: runtime.id)

        if case .preparing = current.phase {
            runtime.task?.cancel()
            runtime.task = nil
            imageAttachments[key] = ImageAttachmentState(phase: .cancelled)
            return
        }

        var activeTransfer: ImageTransferOwner? = runtime.transfer
        guard activeTransfer != nil else {
            runtime.task?.cancel()
            runtime.task = nil
            imageAttachments[key] = ImageAttachmentState(phase: .cancelled)
            return
        }

        imageAttachments[key] = ImageAttachmentState(
            phase: .cancelling,
            mediaType: current.mediaType,
            byteLength: current.byteLength,
            transformations: current.transformations,
            requiresClearConfirmation: current.requiresClearConfirmation
        )

        await activeTransfer?.cancelUpload()
        runtime.task?.cancel()
        runtime.task = nil

        guard imageAttachmentRuntimes[key] === runtime else { return }
        let finalState = activeTransfer?.state ?? .cancelled
        if finalState == .cancelled, let recordID = runtime.recordID {
            do {
                let active = try imageStorageHandle?.activeOwner()
                try active?.snapshots.abandon(id: recordID, confirmed: true)
            } catch {}
            await activeTransfer?.releaseSettledConnectionSlot()
            activeTransfer = nil
            runtime.transfer = nil
            imageStorageHandle?.closeOwner()
            try? imageStorageHandle?.confirmRemoteCancellation(recordID: recordID)
            runtime.recordID = nil
        }
        await applyTransferState(
            finalState,
            runtime: runtime,
            mediaType: current.mediaType,
            byteLength: current.byteLength,
            transformations: current.transformations
        )
    }

    /// Clears a settled image status. If a reference may exist in the terminal draft, requires
    /// `confirmedPossibleReference == true` (after explicit user acknowledgement).
    public func dismissImageAttachment(
        machineID: String,
        sessionID: String,
        confirmedPossibleReference: Bool = false
    ) async {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let current = imageAttachments[key], !current.isInFlight else { return }
        if current.requiresClearConfirmation && !confirmedPossibleReference {
            return
        }
        drafts[key].touch()
        // The chip of a refused selection is not the image that waits on a row.
        if imageAttachmentRuntimes[key]?.setAside == nil {
            await cleanupSettledRuntime(for: key, confirmClearPossibleReference: confirmedPossibleReference)
        }
        imageAttachments[key] = .idle
    }

    // MARK: Once-Only Claim for Separate Ordinary Send

    enum ImageDraftSendClaim {
        case notApplicable
        case blocked(String)
        case claimed(permit: RemiConnection.ImageSendPermit, bindingID: String)
    }

    /// Claims the confirmed image draft at most once for BOTH text-plus-image and image-only
    /// `user_input` Send, deriving the wire binding from the claimed draft and issuing a revocable
    /// send permit. Blocks ordinary Send while any reference may still be present in Claude's draft
    /// and its status is unresolved.
    func claimInsertedImageDraftForSend(
        machineID: String,
        sessionID: String,
        messageID: String,
        origin: OutgoingOrigin,
        contentIsEmpty: Bool,
        requestedClaudeSessionId: String?
    ) -> ImageDraftSendClaim {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        rehydrateImageRecoveryIfNeeded(machineID: machineID, sessionID: sessionID)
        let state = imageAttachments[key] ?? .idle

        switch state.phase {
        case .inserted(let expiry):
            guard let runtime = imageAttachmentRuntimes[key] else {
                return .blocked("The image draft is no longer active. Clear the image status before sending.")
            }
            guard let expiryDate = WireTimestamp.date(from: expiry), Date() < expiryDate else {
                expireImageAttachment(for: key, runtime: runtime)
                return .blocked("The image draft expired. Clear the image status before sending.")
            }
            guard !runtime.sendClaimed else {
                return .blocked("This image draft is already being submitted.")
            }
            guard !sessionHasWaitingQuestions(machineID: machineID, sessionID: sessionID) else {
                return .blocked("Answer the waiting prompt before sending.")
            }
            if let requestedClaudeSessionId,
               !WireGuards.same(requestedClaudeSessionId, runtime.binding.harnessSessionId) {
                return .blocked("The session changed. Clear the image status before sending.")
            }
            guard runtime.endpoint == origin.endpoint,
                  runtime.generation == origin.connection,
                  case .ready(let route) = imageRoute(machineID: machineID, sessionID: sessionID),
                  route.endpoint == runtime.endpoint,
                  route.generation == runtime.generation,
                  route.binding == runtime.binding,
                  holds(runtime.admission)
            else {
                return .blocked("The session changed. Clear the image status before sending.")
            }

            // One-effect fence: claim and mint a revocable socket-write permit before handoff so
            // repeat taps cannot send twice and retirement/expiry synchronously blocks socket write.
            let ticket = ImageEffectTicket()
            let permit = RemiConnection.ImageSendPermit(
                ticket: ticket,
                sessionID: sessionID,
                bindingID: runtime.binding.harnessSessionId,
                expiresAt: expiryDate
            )
            runtime.sendClaimed = true
            runtime.sendMessageID = messageID
            runtime.sendOrigin = origin
            runtime.sendPermit = ticket
            imageAttachments[key] = ImageAttachmentState(
                phase: .sendSubmitting(expiry: expiry),
                mediaType: state.mediaType,
                byteLength: state.byteLength,
                transformations: state.transformations,
                requiresClearConfirmation: true
            )
            return .claimed(permit: permit, bindingID: runtime.binding.harnessSessionId)

        case .inserting, .insertedExpired, .sendSubmitting, .sendUncertain:
            return .blocked("Cannot send while an image reference in the draft is unresolved. Wait for it to finish or clear the image status first.")

        case .uncertain, .insertionRefused:
            if state.requiresClearConfirmation {
                return .blocked("An image reference may still be in the draft. Check the session and clear the image status before sending.")
            }
            return contentIsEmpty
                ? .blocked("Cannot send image draft: confirm an active image in the draft first.")
                : .notApplicable

        case .sendRequested:
            return .blocked("This image draft was already submitted. Clear the image status before sending again.")

        case .idle, .preparing, .uploading, .checking, .cancelling, .staged, .cancelled, .expired, .refused:
            return contentIsEmpty
                ? .blocked("Cannot send image draft: confirm an active image in the draft first.")
                : .notApplicable
        }
    }

    func revokeQueuedImageSend(for key: MachineSessionKey) {
        guard let runtime = imageAttachmentRuntimes[key] else { return }
        _ = runtime.sendPermit?.retire()
    }

    func finishImageDraftSend(
        machineID: String,
        sessionID: String,
        messageID: String,
        result: RemiConnection.ChatSendResult
    ) {
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let runtime = imageAttachmentRuntimes[key],
              runtime.sendMessageID == messageID
        else { return }
        let permitRetirement = runtime.sendPermit?.retire() ?? .noEffect
        runtime.sendPermit = nil
        // If retirement or expiry already transitioned the draft out of `.sendSubmitting`, preserve it.
        guard let state = imageAttachments[key],
              case .sendSubmitting(let expiry) = state.phase
        else { return }

        switch result {
        case .handedOff:
            imageAttachments[key] = ImageAttachmentState(
                phase: .sendRequested(expiry: expiry),
                mediaType: state.mediaType,
                byteLength: state.byteLength,
                transformations: state.transformations,
                requiresClearConfirmation: true
            )
        case .uncertain:
            imageAttachments[key] = ImageAttachmentState(
                phase: .sendUncertain(expiry: expiry),
                mediaType: state.mediaType,
                byteLength: state.byteLength,
                transformations: state.transformations,
                requiresClearConfirmation: true
            )
        case .notInvoked, .deviceKeyUnproven:
            // Only restore the unclaimed `.inserted` state when non-invocation is proven AND the
            // original route, binding, admission and expiry still hold.
            guard permitRetirement == .noEffect else {
                imageAttachments[key] = ImageAttachmentState(
                    phase: .sendUncertain(expiry: expiry),
                    mediaType: state.mediaType,
                    byteLength: state.byteLength,
                    transformations: state.transformations,
                    requiresClearConfirmation: true
                )
                return
            }
            guard let expiryDate = WireTimestamp.date(from: expiry), Date() < expiryDate else {
                expireImageAttachment(for: key, runtime: runtime)
                return
            }
            guard case .ready(let route) = imageRoute(machineID: machineID, sessionID: sessionID),
                  route.endpoint == runtime.endpoint,
                  route.generation == runtime.generation,
                  route.binding == runtime.binding,
                  holds(runtime.admission)
            else {
                imageAttachments[key] = ImageAttachmentState(
                    phase: .uncertain(
                        message: "Added to draft, but the session changed before sending. Check the session before retrying.",
                        expiry: expiry
                    ),
                    mediaType: state.mediaType,
                    byteLength: state.byteLength,
                    transformations: state.transformations,
                    requiresClearConfirmation: true
                )
                return
            }
            runtime.sendClaimed = false
            runtime.sendMessageID = nil
            runtime.sendOrigin = nil
            imageAttachments[key] = ImageAttachmentState(
                phase: .inserted(expiry: expiry),
                mediaType: state.mediaType,
                byteLength: state.byteLength,
                transformations: state.transformations,
                requiresClearConfirmation: true
            )
        }
    }

    func receiveImageSendError(_ error: ErrorMessage, sessionID: String, origin: OutgoingOrigin) {
        guard case .string(let messageID)? = error.details?["messageId"] else { return }
        for (key, runtime) in imageAttachmentRuntimes
            where key.sessionID == sessionID && runtime.sendMessageID == messageID && runtime.sendOrigin == origin {
            guard let state = imageAttachments[key], let expiry = state.expiresAt else { continue }
            imageAttachments[key] = ImageAttachmentState(
                phase: .sendUncertain(expiry: expiry),
                mediaType: state.mediaType,
                byteLength: state.byteLength,
                transformations: state.transformations,
                requiresClearConfirmation: true
            )
        }
    }

    // MARK: Lifecycle & Connection Retirement

    /// Closes open file readers and protected descriptors on background/lock, revokes ALL action
    /// authority and queued send permits, cancels active picker loads, drops transfer owners so the
    /// installation owner releases cleanly, and retains only cleanup-only record IDs (#1313).
    public func retireImageAttachmentsForLifecycle() {
        cancelActiveImageAdmissions { _ in true }
        ownImages.discardAllStaged()
        cancelOwnImageStripDecodes()
        releaseOwnImageViewerDisplay()
        for (key, runtime) in Array(imageAttachmentRuntimes) {
            runtime.cancelTasks()
            let sendRetirement = runtime.sendPermit?.retire()
            runtime.sendPermit = nil
            let slot = runtime.transfer?.connectionSlot
            runtime.transfer?.retireForLifecycle()
            runtime.transfer = nil
            if let slot {
                retiredImageSlotTasks[key] = Task {
                    await slot.connection.retireImageOperationForLifecycle(authority: slot.authority)
                }
            }
            if let recordID = runtime.recordID {
                retiredImageCleanupRecordIDs[key, default: []].insert(recordID)
            }
            imageAttachmentRuntimes[key] = nil
            if runtime.goesWithMessage {
                expireComposerImage(for: key, of: runtime)
                continue
            }
            if let current = imageAttachments[key] {
                switch current.phase {
                case .preparing:
                    imageAttachments[key] = ImageAttachmentState(phase: .cancelled)
                case .uploading, .checking, .cancelling:
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: "Upload stopped when the app paused. Check the session before retrying.",
                            expiry: current.expiresAt
                        ),
                        mediaType: current.mediaType,
                        byteLength: current.byteLength,
                        transformations: current.transformations,
                        requiresClearConfirmation: false
                    )
                case .staged(let expiry):
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: "The app paused before this image was added to the draft. Clear this status and upload again.",
                            expiry: expiry
                        ),
                        mediaType: current.mediaType,
                        byteLength: current.byteLength,
                        transformations: current.transformations,
                        requiresClearConfirmation: false
                    )
                case .inserting(let expiry):
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: "The image reference may be in your draft. Check the session before uploading again.",
                            expiry: expiry
                        ),
                        mediaType: current.mediaType,
                        byteLength: current.byteLength,
                        transformations: current.transformations,
                        requiresClearConfirmation: true
                    )
                case .inserted(let expiry):
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: "Added to draft, but the app paused. Check the session before sending.",
                            expiry: expiry
                        ),
                        mediaType: current.mediaType,
                        byteLength: current.byteLength,
                        transformations: current.transformations,
                        requiresClearConfirmation: true
                    )
                case .sendSubmitting(let expiry):
                    if sendRetirement == .noEffect {
                        imageAttachments[key] = ImageAttachmentState(
                            phase: .uncertain(
                                message: "Added to draft, but the app paused before sending. Check the session before sending.",
                                expiry: expiry
                            ),
                            mediaType: current.mediaType,
                            byteLength: current.byteLength,
                            transformations: current.transformations,
                            requiresClearConfirmation: true
                        )
                    } else {
                        imageAttachments[key] = ImageAttachmentState(
                            phase: .sendUncertain(expiry: expiry),
                            mediaType: current.mediaType,
                            byteLength: current.byteLength,
                            transformations: current.transformations,
                            requiresClearConfirmation: true
                        )
                    }
                case .insertionRefused(let message, let expiry, _):
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: message,
                            expiry: expiry
                        ),
                        mediaType: current.mediaType,
                        byteLength: current.byteLength,
                        transformations: current.transformations,
                        requiresClearConfirmation: current.requiresClearConfirmation
                    )
                default:
                    break
                }
            }
        }
        imageStorageHandle?.closeOwner()
    }

    func imageAttachmentsConnectionLost(_ endpoint: MachineEndpoint) {
        for (id, active) in Array(activeImageAdmissions) where active.endpoint == endpoint {
            activeImageAdmissions.removeValue(forKey: id)?.cancel()
        }
        for (key, runtime) in Array(imageAttachmentRuntimes) where runtime.endpoint == endpoint {
            retireSingleImageAttachment(key: key, runtime: runtime, sessionEnded: false)
        }
    }

    func retireImageAttachments(where predicate: (MachineSessionKey) -> Bool, sessionEnded: Bool = false) {
        cancelActiveImageAdmissions(where: predicate)
        for (key, runtime) in Array(imageAttachmentRuntimes) where predicate(key) {
            retireSingleImageAttachment(key: key, runtime: runtime, sessionEnded: sessionEnded)
        }
    }

    private func retireSingleImageAttachment(
        key: MachineSessionKey,
        runtime: SessionImageAttachmentRuntime,
        sessionEnded: Bool
    ) {
        cancelActiveImageAdmissions { $0 == key }
        discardStagedOwnImage(uploadID: runtime.id)
        runtime.cancelTasks()
        let sendRetirement = runtime.sendPermit?.retire()
        runtime.sendPermit = nil
        let slot = runtime.transfer?.connectionSlot
        runtime.transfer?.retireForLifecycle()
        runtime.transfer = nil
        if let slot {
            retiredImageSlotTasks[key] = Task {
                await slot.connection.retireImageOperationForLifecycle(authority: slot.authority)
            }
        }
        if let recordID = runtime.recordID {
            retiredImageCleanupRecordIDs[key, default: []].insert(recordID)
        }
        guard let current = imageAttachments[key] else {
            imageAttachmentRuntimes[key] = nil
            return
        }
        if runtime.goesWithMessage {
            imageAttachmentRuntimes[key] = nil
            expireComposerImage(for: key, of: runtime)
            return
        }
        if sessionEnded {
            switch current.phase {
            case .staged, .inserted, .inserting, .sendSubmitting, .sendRequested, .sendUncertain, .insertionRefused:
                if let expiry = current.expiresAt {
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .insertedExpired(expiry: expiry),
                        mediaType: current.mediaType,
                        byteLength: current.byteLength,
                        transformations: current.transformations,
                        requiresClearConfirmation: current.requiresClearConfirmation
                    )
                } else {
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .expired(message: "This session ended. Upload the image again in a live session."),
                        mediaType: current.mediaType,
                        byteLength: current.byteLength,
                        transformations: current.transformations
                    )
                }
            case .preparing, .uploading, .checking, .cancelling:
                imageAttachments[key] = ImageAttachmentState(
                    phase: .expired(message: "This session ended before the upload finished."),
                    mediaType: current.mediaType,
                    byteLength: current.byteLength,
                    transformations: current.transformations
                )
            default:
                break
            }
            imageAttachmentRuntimes[key] = nil
            return
        }

        switch current.phase {
        case .preparing:
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: "The connection changed before upload began. Choose the image again.", canRetry: true),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations
            )
        case .uploading, .checking, .cancelling:
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: "The connection changed during upload. Check the session before retrying.",
                    expiry: current.expiresAt
                ),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: false
            )
        case .staged(let expiry):
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: "The connection changed. Clear this status and upload again to add it to a draft.",
                    expiry: expiry
                ),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: false
            )
        case .inserting(let expiry):
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: "The connection changed. Check the session for a possible image reference before uploading again.",
                    expiry: expiry
                ),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: true
            )
        case .inserted(let expiry):
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: "Added to draft, but the connection changed. Check the session before sending.",
                    expiry: expiry
                ),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: true
            )
        case .sendSubmitting(let expiry):
            if sendRetirement == .noEffect {
                imageAttachments[key] = ImageAttachmentState(
                    phase: .uncertain(
                        message: "Added to draft, but the connection changed before sending. Check the session before sending.",
                        expiry: expiry
                    ),
                    mediaType: current.mediaType,
                    byteLength: current.byteLength,
                    transformations: current.transformations,
                    requiresClearConfirmation: true
                )
            } else {
                imageAttachments[key] = ImageAttachmentState(
                    phase: .sendUncertain(expiry: expiry),
                    mediaType: current.mediaType,
                    byteLength: current.byteLength,
                    transformations: current.transformations,
                    requiresClearConfirmation: true
                )
            }
        case .insertionRefused(let message, let expiry, _):
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: message,
                    expiry: expiry
                ),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: current.requiresClearConfirmation
            )
        default:
            break
        }
        imageAttachmentRuntimes[key] = nil
    }

    // MARK: Internal State Mapping & Expiry Timer

    private func applyTransferState(
        _ state: ImageTransferOwner.State,
        runtime: SessionImageAttachmentRuntime,
        mediaType: ImageMediaType?,
        byteLength: Int?,
        transformations: [String]
    ) async {
        let key = runtime.key
        switch state {
        case .staged(let expiry):
            imageAttachments[key] = ImageAttachmentState(
                phase: .staged(expiry: expiry),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations,
                requiresClearConfirmation: false
            )
            scheduleExpiryTimer(for: key, runtime: runtime, expiresAt: expiry)
        case .stagedCleanupPending(let expiry):
            if let recordID = runtime.recordID {
                try? imageStorageHandle?.activeOwner().snapshots.clearAfterStaging(id: recordID)
            }
            imageAttachments[key] = ImageAttachmentState(
                phase: .staged(expiry: expiry),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations,
                requiresClearConfirmation: false
            )
            scheduleExpiryTimer(for: key, runtime: runtime, expiresAt: expiry)
        case .inserted(let expiry):
            imageAttachments[key] = ImageAttachmentState(
                phase: .inserted(expiry: expiry),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations,
                requiresClearConfirmation: true
            )
            scheduleExpiryTimer(for: key, runtime: runtime, expiresAt: expiry)
        case .insertedExpired(let expiry):
            imageAttachments[key] = ImageAttachmentState(
                phase: .insertedExpired(expiry: expiry),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations,
                requiresClearConfirmation: true
            )
        case .insertionRefused(let code, let expiry):
            let canRetry = code == .promptUp || code == .busy || code == .malformed
            imageAttachments[key] = ImageAttachmentState(
                phase: .insertionRefused(
                    message: Self.insertionRefusalMessage(for: code),
                    expiry: expiry,
                    canRetry: canRetry
                ),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations,
                requiresClearConfirmation: !canRetry
            )
            scheduleExpiryTimer(for: key, runtime: runtime, expiresAt: expiry)
        case .insertionUncertain(let expiry):
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: "The image reference may be in your draft. Check the session before uploading again.",
                    expiry: expiry
                ),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations,
                requiresClearConfirmation: true
            )
            scheduleExpiryTimer(for: key, runtime: runtime, expiresAt: expiry)
        case .refused(let code, let unconfirmed):
            runtime.remoteCleanupPending = unconfirmed
            if let recordID = runtime.recordID {
                try? imageStorageHandle?.activeOwner().snapshots.abandon(id: recordID, confirmed: true)
            }
            await runtime.transfer?.releaseSettledConnectionSlot()
            guard ownsChip(runtime) else { return }
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: Self.uploadRefusalMessage(for: code), canRetry: !unconfirmed),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations,
                requiresClearConfirmation: false
            )
        case .unavailable:
            if let recordID = runtime.recordID {
                try? imageStorageHandle?.activeOwner().snapshots.abandon(id: recordID, confirmed: true)
            }
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: "Image upload is not available for this session.", canRetry: false),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations
            )
        case .expired:
            if let recordID = runtime.recordID {
                try? imageStorageHandle?.activeOwner().snapshots.abandon(id: recordID, confirmed: true)
            }
            await runtime.transfer?.releaseSettledConnectionSlot()
            guard ownsChip(runtime) else { return }
            if runtime.goesWithMessage { return expireComposerImage(for: key, of: runtime) }
            imageAttachments[key] = ImageAttachmentState(
                phase: .expired(message: "The image upload expired. Choose the image again to retry."),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations
            )
        case .cancelled:
            if let recordID = runtime.recordID {
                try? imageStorageHandle?.activeOwner().snapshots.abandon(id: recordID, confirmed: true)
            }
            await runtime.transfer?.releaseSettledConnectionSlot()
            guard ownsChip(runtime) else { return }
            imageAttachments[key] = ImageAttachmentState(
                phase: .cancelled,
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations
            )
        case .notInvokedCleanupPending:
            if let recordID = runtime.recordID {
                try? imageStorageHandle?.activeOwner().snapshots.abandon(id: recordID, confirmed: true)
            }
            await runtime.transfer?.releaseSettledConnectionSlot()
            guard ownsChip(runtime) else { return }
            imageAttachments[key] = ImageAttachmentState(
                phase: .refused(message: "Could not start the image upload. Choose the image again to retry.", canRetry: true),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations
            )
        case .uncertain:
            if let recordID = runtime.recordID {
                try? imageStorageHandle?.activeOwner().snapshots.abandon(id: recordID, confirmed: true)
            }
            await runtime.transfer?.releaseSettledConnectionSlot()
            guard ownsChip(runtime) else { return }
            if runtime.goesWithMessage {
                // Nothing of it is in a draft, and no message took it along: only a new upload helps.
                expireComposerImage(for: key, of: runtime)
                return
            }
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: "The host did not confirm the upload. Check the session before retrying.",
                    expiry: nil
                ),
                mediaType: mediaType,
                byteLength: byteLength,
                transformations: transformations,
                requiresClearConfirmation: false
            )
        default:
            break
        }
    }

    /// False once the connection of an image that goes with a message has retired it, which can happen
    /// while its last upload state is applied. The chip then says so, or belongs to a newer image.
    private func ownsChip(_ runtime: SessionImageAttachmentRuntime) -> Bool {
        !runtime.goesWithMessage || imageAttachmentRuntimes[runtime.key] === runtime
    }

    func scheduleExpiryTimer(
        for key: MachineSessionKey,
        runtime: SessionImageAttachmentRuntime,
        expiresAt: String
    ) {
        runtime.expiryTask?.cancel()
        guard let expiryDate = WireTimestamp.date(from: expiresAt) else { return }
        let remaining = expiryDate.timeIntervalSinceNow
        if remaining <= 0 {
            expireImageAttachment(for: key, runtime: runtime)
            return
        }
        // Single one-shot expiry timer (no polling), capped safely for Duration.
        let clampedSeconds = min(remaining, 86_400)
        runtime.expiryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(clampedSeconds))
            guard !Task.isCancelled, let self, self.imageAttachmentRuntimes[key] === runtime else { return }
            self.expireImageAttachment(for: key, runtime: runtime)
        }
    }

    private func expireImageAttachment(for key: MachineSessionKey, runtime: SessionImageAttachmentRuntime) {
        guard imageAttachmentRuntimes[key] === runtime, let current = imageAttachments[key] else { return }
        // A message has claimed the image: the host decides, and the message's result settles it.
        if runtime.goesWithMessage, runtime.sendClaimed { return }
        discardStagedOwnImage(uploadID: runtime.id)
        runtime.cancelTasks()
        _ = runtime.sendPermit?.retire()
        runtime.sendPermit = nil
        let slot = runtime.transfer?.connectionSlot
        runtime.transfer?.retireForLifecycle()
        runtime.transfer = nil
        if let slot {
            retiredImageSlotTasks[key] = Task {
                await slot.connection.retireImageOperationForLifecycle(authority: slot.authority)
            }
        }
        if let recordID = runtime.recordID {
            retiredImageCleanupRecordIDs[key, default: []].insert(recordID)
        }
        imageAttachmentRuntimes[key] = nil
        if runtime.goesWithMessage { return expireComposerImage(for: key, of: runtime) }
        switch current.phase {
        case .staged:
            imageAttachments[key] = ImageAttachmentState(
                phase: .expired(message: "The staged image expired. Choose the image again to upload."),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: false
            )
        case .inserted(let expiry), .sendSubmitting(let expiry), .sendRequested(let expiry), .sendUncertain(let expiry):
            imageAttachments[key] = ImageAttachmentState(
                phase: .insertedExpired(expiry: expiry),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: true
            )
        case .insertionRefused(_, let expiry, _):
            imageAttachments[key] = ImageAttachmentState(
                phase: .expired(message: "The staged image expired at \(Self.formattedExpiry(expiry)). Choose the image again to upload."),
                mediaType: current.mediaType,
                byteLength: current.byteLength,
                transformations: current.transformations,
                requiresClearConfirmation: current.requiresClearConfirmation
            )
        default:
            break
        }
    }

    struct ImageRecoveryScope {
        let machineKey: Data
        let binding: AttachedBinding
    }

    private enum RestoredInsertionStatus {
        case confirmed(expiry: String)
        case uncertain(expiry: String)
    }

    private var liveImageRuntimeRecordIDs: Set<UUID> {
        Set(imageAttachmentRuntimes.values.compactMap(\.recordID))
    }

    private static func isOrphanedPreInsertion(_ exposure: ImageRecoveryLedger.Exposure) -> Bool {
        switch exposure {
        case .copyOrphaned, .preparedOrphaned, .partialOrphaned, .stagingOrphaned, .stagedOrphaned:
            true
        default:
            false
        }
    }

    private func imageRecoveryScope(machineID: String, sessionID: String) -> ImageRecoveryScope? {
        if case .ready(let route) = imageRoute(machineID: machineID, sessionID: sessionID) {
            return ImageRecoveryScope(machineKey: route.machineKey, binding: route.binding)
        }
        guard let machine = machine(withIdentifier: machineID),
              let binding = attachedBinding(of: machine, sessionID: sessionID),
              LegacyComposer.insertsImages(binding.harness.rawValue)
        else { return nil }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard let route = routeBySession[key],
              let generation = connectionGenerations[route],
              let hello = helloAcksByEndpoint[route],
              hello.generation == generation,
              let authorityKey = hello.authorityKey
        else { return nil }
        if let ackSessionID = hello.sessionId, !WireGuards.same(ackSessionID, sessionID) {
            return nil
        }
        if let helloHarnessSessionID = hello.harnessSessionId,
           !WireGuards.same(helloHarnessSessionID, binding.harnessSessionId) {
            return nil
        }
        return ImageRecoveryScope(machineKey: authorityKey, binding: binding)
    }

    /// Rehydrates cleanup-only record IDs after app relaunch so scope-matched confirmed or
    /// uncertain insertions block ordinary Send until confirmed Clear Status, and orphaned
    /// pre-insertion records can be compacted via Clear Status (#1313).
    /// Never revives transfer/insertion authority and never compacts `.insertionUncertain`.
    func rehydrateImageRecoveryIfNeeded(machineID: String, sessionID: String) {
        guard hasExistingImageRecoveryStorage() else { return }
        let key = sessionKey(machineID: machineID, sessionID: sessionID)
        guard imageAttachmentRuntimes[key] == nil else { return }
        // Only the older path leaves a reference in a draft that a later Send would take along. On the
        // composer's path nothing of an earlier run is attached, and the next image clears the records.
        guard let machine = machine(withIdentifier: machineID), composerPath(for: key, machine: machine) == .legacy else {
            captureOrphanedImageRecords(for: key)
            return
        }
        let routeReady: Bool
        if case .ready = imageRoute(machineID: machineID, sessionID: sessionID) {
            routeReady = true
        } else {
            routeReady = false
        }
        let scope = imageRecoveryScope(machineID: machineID, sessionID: sessionID)
        guard routeReady || scope != nil else { return }
        guard let handle = try? resolvedImageStorageHandle() else { return }
        let liveIDs = liveImageRuntimeRecordIDs

        let result: (insertion: RestoredInsertionStatus?, orphanedStagedExpiry: String?)? = {
            guard let owner = try? handle.activeOwner() else { return nil }
            captureBlockingRecoveryRecords(from: owner, for: key, scope: scope, excluding: liveIDs, handle: handle)

            var restoredInsertion: RestoredInsertionStatus?
            var orphanedStagedExpiry: String?
            for record in owner.journal.snapshot.records where !liveIDs.contains(record.id) {
                switch record.exposure {
                case .insertionUncertain(let expiry):
                    guard !handle.acknowledgedUncertainInsertionIDs.contains(record.id),
                          let scope,
                          let fp = record.fingerprint,
                          owner.matchesScope(fp, machineKey: scope.machineKey, sessionID: key.sessionID, binding: scope.binding)
                    else { continue }
                    restoredInsertion = .uncertain(expiry: expiry)
                case .insertionConfirmed(let expiry):
                    guard let scope,
                          let fp = record.fingerprint,
                          owner.matchesScope(fp, machineKey: scope.machineKey, sessionID: key.sessionID, binding: scope.binding)
                    else { continue }
                    if case .uncertain = restoredInsertion {
                        // Preserve uncertain precedence when both exist in this scope.
                    } else {
                        restoredInsertion = .confirmed(expiry: expiry)
                    }
                case .stagedOrphaned(let expiry):
                    if orphanedStagedExpiry == nil {
                        orphanedStagedExpiry = expiry
                    }
                default:
                    break
                }
            }
            return (restoredInsertion, orphanedStagedExpiry)
        }()

        if imageAttachmentRuntimes.values.allSatisfy({ $0.transfer == nil && $0.recordID == nil }) {
            handle.closeOwner()
        }

        guard let result else { return }
        let current = imageAttachments[key] ?? .idle
        if let insertion = result.insertion {
            let canRestoreInsertion: Bool = {
                switch current.phase {
                case .idle, .cancelled, .expired, .refused:
                    true
                case .uncertain:
                    !current.requiresClearConfirmation
                default:
                    false
                }
            }()
            if canRestoreInsertion {
                switch insertion {
                case .confirmed(let expiry):
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: "An image reference was added to this draft before restart. Check the session and clear this status before sending.",
                            expiry: expiry
                        ),
                        requiresClearConfirmation: true
                    )
                case .uncertain(let expiry):
                    imageAttachments[key] = ImageAttachmentState(
                        phase: .uncertain(
                            message: "An image reference may already be in this draft from before restart. Check the session and clear this status before sending.",
                            expiry: expiry
                        ),
                        requiresClearConfirmation: true
                    )
                }
            }
            return
        }

        if routeReady, let orphanedStagedExpiry = result.orphanedStagedExpiry, current.phase == .idle {
            imageAttachments[key] = ImageAttachmentState(
                phase: .uncertain(
                    message: "An earlier staged image from before restart needs to be cleared before uploading a new image.",
                    expiry: orphanedStagedExpiry
                ),
                requiresClearConfirmation: false
            )
        }
    }

    func captureBlockingRecoveryRecords(
        from owner: ImageInstallationOwner,
        for key: MachineSessionKey,
        scope: ImageRecoveryScope? = nil,
        excluding liveIDs: Set<UUID>? = nil,
        handle: ImageAttachmentStorageHandle? = nil
    ) {
        let excludedIDs = liveIDs ?? liveImageRuntimeRecordIDs
        let resolvedScope = scope ?? imageRecoveryScope(machineID: key.machineID, sessionID: key.sessionID)
        let acknowledged = handle?.acknowledgedUncertainInsertionIDs ?? imageStorageHandle?.acknowledgedUncertainInsertionIDs ?? []
        for record in owner.journal.snapshot.records where !excludedIDs.contains(record.id) {
            switch record.exposure {
            case .copyOrphaned, .preparedOrphaned, .partialOrphaned, .stagingOrphaned, .stagedOrphaned:
                rehydratedBlockingImageRecordIDs.insert(record.id)
            case .insertionConfirmed:
                if let resolvedScope,
                   let fp = record.fingerprint,
                   owner.matchesScope(fp, machineKey: resolvedScope.machineKey, sessionID: key.sessionID, binding: resolvedScope.binding) {
                    retiredImageCleanupRecordIDs[key, default: []].insert(record.id)
                }
            case .insertionUncertain:
                if !acknowledged.contains(record.id),
                   let resolvedScope,
                   let fp = record.fingerprint,
                   owner.matchesScope(fp, machineKey: resolvedScope.machineKey, sessionID: key.sessionID, binding: resolvedScope.binding) {
                    retiredImageCleanupRecordIDs[key, default: []].insert(record.id)
                }
            default:
                break
            }
        }
    }

    func hasExistingImageRecoveryStorage() -> Bool {
        if imageStorageHandle != nil || imageStorageFactory != nil { return true }
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return false
        }
        let journalPath = base
            .appendingPathComponent("Remi", isDirectory: true)
            .appendingPathComponent("image-transfers", isDirectory: true)
            .appendingPathComponent(".image-journal", isDirectory: false)
            .path
        return FileManager.default.fileExists(atPath: journalPath)
    }

    func cleanupSettledRuntime(for key: MachineSessionKey, confirmClearPossibleReference: Bool) async {
        if let slotTask = retiredImageSlotTasks.removeValue(forKey: key) {
            await slotTask.value
        }
        var sessionRecordIDs = retiredImageCleanupRecordIDs.removeValue(forKey: key) ?? []
        if let runtime = imageAttachmentRuntimes.removeValue(forKey: key) {
            discardStagedOwnImage(uploadID: runtime.id)
            noteEndOfSetAsideImage(runtime)
            runtime.cancelTasks()
            _ = runtime.sendPermit?.retire()
            runtime.sendPermit = nil
            await runtime.transfer?.releaseSettledConnectionSlot()
            runtime.transfer = nil
            if let recordID = runtime.recordID {
                sessionRecordIDs.insert(recordID)
            }
        }
        let liveIDsBeforeOpen = liveImageRuntimeRecordIDs
        sessionRecordIDs.subtract(liveIDsBeforeOpen)
        rehydratedBlockingImageRecordIDs.subtract(liveIDsBeforeOpen)
        let globalCandidateIDs = rehydratedBlockingImageRecordIDs.subtracting(liveIDsBeforeOpen)
        var recordIDs = sessionRecordIDs.union(globalCandidateIDs)
        guard !recordIDs.isEmpty else { return }
        guard let handle = imageStorageHandle ?? (hasExistingImageRecoveryStorage() ? (try? resolvedImageStorageHandle()) : nil) else {
            retiredImageCleanupRecordIDs[key, default: []].formUnion(sessionRecordIDs)
            return
        }
        // Inspect and abandon local snapshots in an inner scope so `owner` (and its lease claim)
        // can be released before maintenance compaction claims the lease.
        let exposuresByID: [UUID: ImageRecoveryLedger.Exposure]? = {
            guard let owner = try? handle.activeOwner() else { return nil }
            let liveIDsBeforeAbandon = liveImageRuntimeRecordIDs
            var map: [UUID: ImageRecoveryLedger.Exposure] = [:]
            for recordID in recordIDs where !liveIDsBeforeAbandon.contains(recordID) {
                guard let exposure = owner.journal.snapshot.records.first(where: { $0.id == recordID })?.exposure else {
                    continue
                }
                let isSessionOwned = sessionRecordIDs.contains(recordID)
                guard isSessionOwned || Self.isOrphanedPreInsertion(exposure) else {
                    continue
                }
                if owner.journal.snapshot.localSnapshotID == recordID {
                    try? owner.snapshots.abandon(id: recordID, confirmed: true)
                }
                if let updatedExposure = owner.journal.snapshot.records.first(where: { $0.id == recordID })?.exposure {
                    map[recordID] = updatedExposure
                }
            }
            return map
        }()
        guard let exposuresByID else {
            // Storage unavailable (for example locked Keychain): retain session cleanup IDs for a later retry.
            retiredImageCleanupRecordIDs[key, default: []].formUnion(sessionRecordIDs)
            return
        }
        if confirmClearPossibleReference {
            for recordID in sessionRecordIDs {
                if case .insertionUncertain = exposuresByID[recordID] {
                    handle.acknowledgedUncertainInsertionIDs.insert(recordID)
                } else if case .insertionInFlight = exposuresByID[recordID] {
                    handle.acknowledgedUncertainInsertionIDs.insert(recordID)
                }
            }
        }
        let liveIDsBeforeCompaction = liveImageRuntimeRecordIDs
        recordIDs.subtract(liveIDsBeforeCompaction)
        if imageAttachmentRuntimes.values.contains(where: { $0.transfer != nil || $0.recordID != nil }) {
            for recordID in sessionRecordIDs where !liveIDsBeforeCompaction.contains(recordID) {
                guard let exposure = exposuresByID[recordID] else { continue }
                switch exposure {
                case .insertionInFlight, .insertionUncertain:
                    break
                default:
                    retiredImageCleanupRecordIDs[key, default: []].insert(recordID)
                }
            }
            return
        }
        handle.closeOwner()
        for recordID in recordIDs where !liveImageRuntimeRecordIDs.contains(recordID) {
            guard let exposure = exposuresByID[recordID] else {
                rehydratedBlockingImageRecordIDs.remove(recordID)
                continue
            }
            let isSessionOwned = sessionRecordIDs.contains(recordID)
            switch exposure {
            case .insertionConfirmed where confirmClearPossibleReference && isSessionOwned:
                if (try? handle.compactConfirmedInsertion(recordID: recordID, confirmed: true)) != nil {
                    rehydratedBlockingImageRecordIDs.remove(recordID)
                } else {
                    retiredImageCleanupRecordIDs[key, default: []].insert(recordID)
                }
            case .insertionInFlight, .insertionUncertain, .insertionConfirmed:
                // Never compact an uncertain insertion; retain its durable fence across relaunch.
                if case .insertionConfirmed = exposure, isSessionOwned {
                    retiredImageCleanupRecordIDs[key, default: []].insert(recordID)
                }
            default:
                guard isSessionOwned || Self.isOrphanedPreInsertion(exposure) else { continue }
                if (try? handle.compactNoInsertion(recordID: recordID, confirmed: true)) != nil {
                    rehydratedBlockingImageRecordIDs.remove(recordID)
                } else if isSessionOwned {
                    retiredImageCleanupRecordIDs[key, default: []].insert(recordID)
                }
            }
        }
    }

    func resolvedImageStorageHandle() throws -> ImageAttachmentStorageHandle {
        if let imageStorageHandle { return imageStorageHandle }
        let created = try (imageStorageFactory?() ?? ImageAttachmentStorageHandle.openProduction())
        imageStorageHandle = created
        return created
    }

    static func formattedExpiry(_ isoTimestamp: String) -> String {
        guard let date = WireTimestamp.date(from: isoTimestamp) else { return isoTimestamp }
        return date.formatted(date: .abbreviated, time: .shortened)
    }

    private static func uploadRefusalMessage(for code: ImageUploadRefusalCode) -> String {
        switch code {
        case .malformed:
            "The host rejected this image request. Choose the image again to retry."
        case .unavailable:
            "Image upload is no longer available for this session."
        case .busy:
            "The host is handling another image upload. Try again in a moment."
        case .conflict:
            "This upload could not be continued. Choose the image again to retry."
        case .sequence:
            "The host could not confirm upload progress. Choose the image again to retry."
        case .integrity:
            "The host could not verify this image. Choose it again to retry."
        case .unsupportedMedia:
            "Choose a PNG or JPEG image."
        case .decodeFailed:
            "The host could not read this image. Choose another PNG or JPEG."
        case .expired:
            "The upload took too long. Choose the image again to retry."
        case .bindingChanged:
            "The session changed during this upload. Choose the image again."
        case .cleanupFailed:
            "The host could not confirm upload cleanup. Check the session before retrying."
        }
    }

    private static func insertionRefusalMessage(for code: ImageInsertionRefusalCode) -> String {
        switch code {
        case .busy:
            "The host is busy. Upload and try Add to draft again in a moment."
        case .promptUp:
            "Answer the waiting prompt before adding this image to the draft."
        case .conflict:
            "This image may already be in the draft. Check the session before uploading again."
        case .unavailable:
            "This request is no longer available. Check the session before uploading again."
        case .bindingChanged:
            "The session changed. Check its draft before uploading this image again."
        case .expired:
            "The staged image expired. Upload the image again."
        case .malformed:
            "The host could not accept this draft request. Upload the image again."
        }
    }

    private static func storageFailureMessage(for error: Error) -> String {
        if let ledgerError = error as? ImageRecoveryLedger.Failure {
            switch ledgerError {
            case .localSlotBusy, .stagedActionOutstanding, .insertionInFlight:
                return "Finish or clear the current image attachment before starting another."
            case .recordCapacity:
                return "Image recovery storage is full. Clear completed image statuses and try again."
            default:
                break
            }
        }
        return "Could not prepare private storage for this image. Try again."
    }
}
