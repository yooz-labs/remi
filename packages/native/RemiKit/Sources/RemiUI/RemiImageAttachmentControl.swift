import Darwin
import ImageIO
import RemiKit
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#endif

/// Explicit image-attachment callbacks and state supplied by a live session screen (#1313).
public struct RemiImageAttachmentActions {
    public var state: ImageAttachmentState
    public var unavailableReason: String?
    public var canSendImageOnly: Bool
    public var onChoosePhoto: (() -> Void)?
    public var onChooseFile: (() -> Void)?
    public var onPasteImage: (() -> Void)?
    public var onCancel: (() -> Void)?
    public var onAddToDraft: (() -> Void)?
    public var onClearStatus: ((Bool) -> Void)?

    public init(
        state: ImageAttachmentState = .idle,
        unavailableReason: String? = nil,
        canSendImageOnly: Bool = false,
        onChoosePhoto: (() -> Void)? = nil,
        onChooseFile: (() -> Void)? = nil,
        onPasteImage: (() -> Void)? = nil,
        onCancel: (() -> Void)? = nil,
        onAddToDraft: (() -> Void)? = nil,
        onClearStatus: ((Bool) -> Void)? = nil
    ) {
        self.state = state
        self.unavailableReason = unavailableReason
        self.canSendImageOnly = canSendImageOnly
        self.onChoosePhoto = onChoosePhoto
        self.onChooseFile = onChooseFile
        self.onPasteImage = onPasteImage
        self.onCancel = onCancel
        self.onAddToDraft = onAddToDraft
        self.onClearStatus = onClearStatus
    }
}

/// Decides whether an explicit Command-V key press in the Mac composer should route to
/// direct Claude image paste rather than standard text paste (#1313, #1641).
public enum RemiImagePastePolicy {
    public static func shouldHandleComposerPaste(
        hasPlainText: Bool,
        hasImageData: Bool,
        canPasteImage: Bool
    ) -> Bool {
        canPasteImage && hasImageData && !hasPlainText
    }

    #if os(macOS)
    public enum MacPasteHandling: Equatable, Sendable {
        case ignored
        case handled
    }

    public enum MacPasteboardInspection: Equatable, Sendable {
        case supported(
            pasteboardTypeRawValue: String,
            contentType: UTType,
            pasteboardNameRawValue: String,
            changeCount: Int
        )
        case tiffUnsupported
        case unavailable(String)
    }

    public static let supportedPasteboardImageTypes: [NSPasteboard.PasteboardType] = [
        .png,
        NSPasteboard.PasteboardType(UTType.jpeg.identifier),
        NSPasteboard.PasteboardType(UTType.heic.identifier),
        NSPasteboard.PasteboardType(UTType.heif.identifier),
    ]

    public static let plainTextPasteboardTypes: [NSPasteboard.PasteboardType] = [
        .string,
        NSPasteboard.PasteboardType("public.utf8-plain-text"),
        NSPasteboard.PasteboardType("public.utf16-plain-text"),
    ]

    /// Production Mac Command-V paste handler (#1313, #1641).
    ///
    /// Checks modifier and eligibility FIRST, then inspects ONLY advertised `NSPasteboard` types
    /// via `availableType(from:)` without materializing any image bytes. Invokes `onPasteImage`
    /// at most once so image bytes are materialized once inside the admitted paste action.
    @MainActor
    public static func handleMacComposerPaste(
        modifiers: EventModifiers,
        canPasteImage: Bool,
        pasteboard: NSPasteboard = .general,
        onPasteImage: () -> Void
    ) -> MacPasteHandling {
        guard modifiers == .command, canPasteImage else { return .ignored }
        let hasPlainText = pasteboard.availableType(from: plainTextPasteboardTypes) != nil
        guard !hasPlainText else { return .ignored }
        let hasSupportedImage = pasteboard.availableType(from: supportedPasteboardImageTypes) != nil
        guard shouldHandleComposerPaste(
            hasPlainText: hasPlainText,
            hasImageData: hasSupportedImage,
            canPasteImage: canPasteImage
        ) else {
            return .ignored
        }
        onPasteImage()
        return .handled
    }

    /// Inspects ONLY advertised `NSPasteboard` types before reading any bytes (#1313, #1641).
    @MainActor
    public static func inspectMacPasteboard(_ pasteboard: NSPasteboard = .general) -> MacPasteboardInspection {
        let supportedPairs: [(NSPasteboard.PasteboardType, UTType)] = [
            (.png, .png),
            (NSPasteboard.PasteboardType(UTType.jpeg.identifier), .jpeg),
            (NSPasteboard.PasteboardType(UTType.heic.identifier), .heic),
            (NSPasteboard.PasteboardType(UTType.heif.identifier), .heif),
        ]
        if let matched = pasteboard.availableType(from: supportedPairs.map(\.0)),
           let pair = supportedPairs.first(where: { $0.0 == matched }) {
            return .supported(
                pasteboardTypeRawValue: pair.0.rawValue,
                contentType: pair.1,
                pasteboardNameRawValue: pasteboard.name.rawValue,
                changeCount: pasteboard.changeCount
            )
        }
        if pasteboard.availableType(from: [.tiff]) != nil {
            return .tiffUnsupported
        }
        return .unavailable("No PNG, JPEG, or HEIC image is on the clipboard.")
    }

    /// Reads an already-inspected pasteboard image type once (checking `changeCount` both before
    /// and after `data(forType:)`, raw byte cap, and image container type via `CGImageSource`
    /// without decoding raster pixels).
    public static func readInspectedMacPasteboardImage(
        pasteboardNameRawValue: String,
        pasteboardTypeRawValue: String,
        expectedChangeCount: Int,
        maxBytes: Int = RemiImageNormalizer.maxRawInputBytes
    ) throws -> RemiBoundedImageFileReader.LoadedImage {
        try Task.checkCancellation()
        let pasteboard = NSPasteboard(name: NSPasteboard.Name(pasteboardNameRawValue))
        guard pasteboard.changeCount == expectedChangeCount else {
            throw RemiBoundedImageFileReader.Failure.staleClipboard
        }
        let pbType = NSPasteboard.PasteboardType(pasteboardTypeRawValue)
        guard let data = pasteboard.data(forType: pbType), !data.isEmpty else {
            guard pasteboard.changeCount == expectedChangeCount else {
                throw RemiBoundedImageFileReader.Failure.staleClipboard
            }
            throw RemiImageNormalizer.Failure.empty
        }
        guard pasteboard.changeCount == expectedChangeCount else {
            throw RemiBoundedImageFileReader.Failure.staleClipboard
        }
        guard data.count <= maxBytes else {
            throw RemiImageNormalizer.Failure.tooLarge
        }
        let contentType = try RemiBoundedImageFileReader.classifySupportedImageContainer(data)
        return RemiBoundedImageFileReader.LoadedImage(data: data, contentType: contentType)
    }
    #endif
}

/// Bounded POSIX descriptor image reader for file picker, PhotosPicker `FileRepresentation`,
/// and drag-and-drop temporary files (#1313, #1641).
///
/// Opens files with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC`, validates regular-file
/// type and byte ceiling via `fstat` on the opened descriptor (preventing pathname TOCTOU,
/// symlink traversal, and FIFO blocking), enforces hard chunked byte bounds, and rejects TIFF
/// and unsupported formats via `CGImageSource` header inspection without raster allocation.
public enum RemiBoundedImageFileReader {
    public enum Failure: Error, Equatable, Sendable {
        case accessDenied
        case notRegularFile
        case tiffUnsupported
        case staleClipboard
        case readFailed

        public var userMessage: String {
            switch self {
            case .accessDenied:
                "Could not access the selected file. Choose the file again."
            case .notRegularFile:
                "Choose a regular PNG, JPEG, or HEIC image file."
            case .tiffUnsupported:
                "TIFF images are not supported. Choose a PNG, JPEG, or HEIC image."
            case .staleClipboard:
                "The clipboard changed while reading the image. Copy the image and paste again."
            case .readFailed:
                "Could not read the selected image file. Choose a PNG, JPEG, or HEIC image."
            }
        }
    }

    public struct LoadedImage: Sendable, Equatable {
        public let data: Data
        public let contentType: UTType

        public init(data: Data, contentType: UTType) {
            self.data = data
            self.contentType = contentType
        }
    }

    public static func readRegularFileBounded(
        url: URL,
        requireSecurityScope: Bool,
        maxBytes: Int = RemiImageNormalizer.maxRawInputBytes,
        acquireSecurityScope: (URL) -> Bool = { $0.startAccessingSecurityScopedResource() },
        releaseSecurityScope: (URL) -> Void = { $0.stopAccessingSecurityScopedResource() }
    ) throws -> LoadedImage {
        try Task.checkCancellation()
        guard url.isFileURL else { throw Failure.notRegularFile }
        let scoped: Bool
        if requireSecurityScope {
            scoped = acquireSecurityScope(url)
            guard scoped else { throw Failure.accessDenied }
        } else {
            scoped = false
        }
        defer {
            if scoped {
                releaseSecurityScope(url)
            }
        }

        let fd: Int32 = url.withUnsafeFileSystemRepresentation { path in
            guard let path else { return -1 }
            return Darwin.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        }
        guard fd >= 0 else {
            if errno == ELOOP {
                throw Failure.notRegularFile
            }
            if errno == EACCES || errno == EPERM {
                throw Failure.accessDenied
            }
            throw Failure.readFailed
        }
        defer { Darwin.close(fd) }

        var st = stat()
        guard Darwin.fstat(fd, &st) == 0 else {
            throw Failure.readFailed
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw Failure.notRegularFile
        }
        if st.st_size <= 0 {
            throw RemiImageNormalizer.Failure.empty
        }
        if st.st_size > Int64(maxBytes) {
            throw RemiImageNormalizer.Failure.tooLarge
        }

        var collected = Data()
        var buffer = [UInt8](repeating: 0, count: 65_536)
        while true {
            try Task.checkCancellation()
            let remaining = maxBytes - collected.count + 1
            let toRead = min(buffer.count, remaining)
            let bytesRead = buffer.withUnsafeMutableBytes { rawBuffer -> Int in
                guard let base = rawBuffer.baseAddress else { return -1 }
                return Darwin.read(fd, base, toRead)
            }
            if bytesRead < 0 {
                if errno == EINTR { continue }
                throw Failure.readFailed
            }
            if bytesRead == 0 {
                break
            }
            if collected.count + bytesRead > maxBytes {
                throw RemiImageNormalizer.Failure.tooLarge
            }
            collected.append(contentsOf: buffer[0..<bytesRead])
        }

        guard !collected.isEmpty else {
            throw RemiImageNormalizer.Failure.empty
        }
        let contentType = try classifySupportedImageContainer(collected)
        return LoadedImage(data: collected, contentType: contentType)
    }

    public static func classifySupportedImageContainer(_ data: Data) throws -> UTType {
        let options: [CFString: Any] = [
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldAllowFloat: false,
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, options as CFDictionary),
              let rawType = CGImageSourceGetType(source) as String?,
              let detectedType = UTType(rawType)
        else {
            throw RemiImageNormalizer.Failure.corruptImage
        }
        if detectedType.conforms(to: .tiff) {
            throw Failure.tiffUnsupported
        }
        if detectedType.conforms(to: .png) {
            return .png
        }
        if detectedType.conforms(to: .jpeg) {
            return .jpeg
        }
        if detectedType.conforms(to: .heic) {
            return .heic
        }
        if detectedType.conforms(to: .heif) {
            return .heif
        }
        throw RemiImageNormalizer.Failure.unsupportedFormat
    }
}

/// How a Board tile responds to its image-attachment button (#1313).
/// A Board tile never owns a parallel upload or insertion flow; it either explains why
/// attachments are unavailable or offers to open the owning session.
public enum RemiBoardTileImageAvailability: Equatable, Sendable {
    case openSession
    case unavailable(String)
}

/// Leading composer control for explicit direct Claude image paste and attach (#1313).
public struct RemiImageAttachmentControl: View {
    let actions: RemiImageAttachmentActions
    @ScaledMetric(relativeTo: .body) private var controlSize: CGFloat = RemiTheme.Size.minimumTapTarget
    @State private var showingUnavailable = false

    public init(actions: RemiImageAttachmentActions) {
        self.actions = actions
    }

    private var canPick: Bool {
        actions.unavailableReason == nil
            && !actions.state.isInFlight
            && actions.state.canStartNewSelection
    }

    public var body: some View {
        if let reason = actions.unavailableReason {
            unavailableButton(reason: reason)
        } else {
            attachMenu
        }
    }

    private func unavailableButton(reason: String) -> some View {
        Button { showingUnavailable = true } label: {
            Image(systemName: "paperclip")
                .font(.body.weight(.semibold))
                .frame(width: controlSize, height: controlSize)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .foregroundStyle(.secondary)
        .accessibilityLabel("Image attachments unavailable")
        .accessibilityHint("Shows why image attachments are unavailable")
        .help(reason)
        .alert("Image attachments unavailable", isPresented: $showingUnavailable) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(reason)
        }
    }

    private var attachMenu: some View {
        Menu {
            if let onChoosePhoto = actions.onChoosePhoto {
                Button("Choose Photo", systemImage: "photo.on.rectangle") {
                    onChoosePhoto()
                }
            }
            if let onChooseFile = actions.onChooseFile {
                Button("Choose File", systemImage: "doc") {
                    onChooseFile()
                }
            }
            if let onPasteImage = actions.onPasteImage {
                Button("Paste Image", systemImage: "doc.on.clipboard") {
                    onPasteImage()
                }
            }
        } label: {
            Image(systemName: "paperclip")
                .font(.body.weight(.semibold))
                .frame(width: controlSize, height: controlSize)
                .contentShape(.circle)
        }
        #if os(macOS)
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help(canPick
            ? "Attach or paste an image for this Claude session"
            : "Finish or clear the current image attachment first")
        #else
        .buttonStyle(.plain)
        #endif
        .foregroundStyle(canPick ? Color.primary : Color.secondary)
        .opacity(canPick ? 1 : 0.45)
        .disabled(!canPick)
        .accessibilityLabel("Attach image")
        .accessibilityHint(canPick
            ? "Choose a photo, file, or paste an image to stage for this Claude session"
            : "Finish or clear the current image attachment first")
    }
}

/// Compact status card above the composer showing staging progress, explicit Add to draft,
/// original host expiry, uncertainty, and clear-status confirmation (#1313).
public struct RemiImageAttachmentStatusStrip: View {
    let actions: RemiImageAttachmentActions
    let promptWaiting: Bool
    @State private var confirmingClear = false

    public init(actions: RemiImageAttachmentActions, promptWaiting: Bool = false) {
        self.actions = actions
        self.promptWaiting = promptWaiting
    }

    public var body: some View {
        if actions.state.phase != .idle {
            VStack(alignment: .leading, spacing: RemiTheme.Spacing.xs) {
                headerRow
                transformationCaption
                expiryCaption
                actionRow
            }
            .padding(.horizontal, RemiTheme.Spacing.s)
            .padding(.vertical, RemiTheme.Spacing.xs)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RemiTheme.Color.elevatedSurface, in: .rect(cornerRadius: RemiTheme.Radius.control))
            .overlay {
                RoundedRectangle(cornerRadius: RemiTheme.Radius.control)
                    .stroke(RemiTheme.Color.hairline, lineWidth: 1)
                    .allowsHitTesting(false)
            }
            .confirmationDialog(
                "Clear image status?",
                isPresented: $confirmingClear,
                titleVisibility: .visible
            ) {
                Button("Clear status", role: .destructive) {
                    actions.onClearStatus?(true)
                }
                Button("Keep status", role: .cancel) {}
            } message: {
                Text(clearConfirmationMessage)
            }
        }
    }

    @ViewBuilder private var headerRow: some View {
        HStack(alignment: .top, spacing: RemiTheme.Spacing.xs) {
            leadingIcon
            VStack(alignment: .leading, spacing: 2) {
                Text(headlineText)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.primary)
                if let detail = detailText {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if case .uploading(let sent, let total) = actions.state.phase, total > 0 {
                    ProgressView(value: Double(min(sent, total)), total: Double(total))
                        .tint(RemiTheme.Color.attention)
                        .accessibilityLabel("Image upload progress")
                        .accessibilityValue("\(Self.formatBytes(sent)) of \(Self.formatBytes(total))")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            trailingDismissButton
        }
    }

    @ViewBuilder private var leadingIcon: some View {
        switch actions.state.phase {
        case .preparing, .uploading, .checking, .cancelling, .inserting, .sendSubmitting:
            ProgressView()
                .controlSize(.small)
                .padding(.top, 2)
        case .staged, .inserted, .sendRequested:
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(.green)
                .accessibilityHidden(true)
        case .refused, .insertionRefused, .uncertain, .sendUncertain, .expired, .insertedExpired:
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(RemiTheme.Color.attention)
                .accessibilityHidden(true)
        case .cancelled, .idle:
            Image(systemName: "photo")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
        }
    }

    @ViewBuilder private var trailingDismissButton: some View {
        if actions.state.isInFlight {
            if canCancelInFlight, let onCancel = actions.onCancel {
                Button("Cancel") { onCancel() }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
            }
        } else if actions.onClearStatus != nil {
            Button {
                if actions.state.requiresClearConfirmation {
                    confirmingClear = true
                } else {
                    actions.onClearStatus?(false)
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .frame(minWidth: 28, minHeight: 28)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Clear image status")
        }
    }

    @ViewBuilder private var transformationCaption: some View {
        if !actions.state.transformations.isEmpty {
            Text(actions.state.transformations.joined(separator: ". ") + ".")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var expiryCaption: some View {
        if let expiry = actions.state.expiresAt, showsExpiryCaption {
            Text("Send before \(Self.formattedExpiry(expiry)), before this session ends.")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }

    @ViewBuilder private var actionRow: some View {
        if case .staged = actions.state.phase, let onAddToDraft = actions.onAddToDraft {
            HStack(spacing: RemiTheme.Spacing.s) {
                Button("Add to draft") { onAddToDraft() }
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.borderedProminent)
                    .tint(RemiTheme.Color.attention)
                    .foregroundStyle(RemiTheme.Color.attentionInk)
                    .disabled(promptWaiting)
                if promptWaiting {
                    Text("Answer the waiting prompt first.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var canCancelInFlight: Bool {
        switch actions.state.phase {
        case .preparing, .uploading, .checking:
            true
        default:
            false
        }
    }

    private var showsExpiryCaption: Bool {
        switch actions.state.phase {
        case .staged, .inserting, .inserted, .sendSubmitting, .sendRequested, .sendUncertain, .insertionRefused, .uncertain:
            true
        default:
            false
        }
    }

    private var headlineText: String {
        switch actions.state.phase {
        case .idle:
            ""
        case .preparing:
            "Preparing image..."
        case .uploading(let sent, let total):
            "Uploading image (\(Self.formatBytes(sent)) / \(Self.formatBytes(total)))"
        case .checking:
            "Checking uploaded image..."
        case .cancelling:
            "Cancelling upload..."
        case .staged:
            "Image ready"
        case .inserting:
            "Adding image to draft..."
        case .inserted(let expiry):
            "Added to draft. Send before \(Self.formattedExpiry(expiry))."
        case .insertedExpired:
            "Image reference expired"
        case .sendSubmitting:
            "Sending image draft..."
        case .sendRequested:
            "Send request received"
        case .sendUncertain:
            "Send was not confirmed"
        case .refused:
            "Image upload unavailable"
        case .insertionRefused:
            "Could not add image to draft"
        case .uncertain:
            "Image status is unclear"
        case .expired:
            "Image expired"
        case .cancelled:
            "Image upload cancelled"
        }
    }

    private var detailText: String? {
        switch actions.state.phase {
        case .staged:
            "Add to draft first, then use Send when ready. Staging does not send to Claude."
        case .inserted:
            "Use Send when ready, with or without text."
        case .insertedExpired:
            "If you have not sent it, remove the expired reference from the terminal draft and upload again."
        case .sendRequested:
            "Check the session to confirm Claude received the draft."
        case .sendUncertain:
            "Check the session and message status before retrying; the original image deadline still applies."
        case .refused(let message, _):
            message
        case .insertionRefused(let message, _, _):
            message
        case .uncertain(let message, _):
            message
        case .expired(let message):
            message
        default:
            nil
        }
    }

    private var clearConfirmationMessage: String {
        if let expiry = actions.state.expiresAt {
            return "Clearing this status does not remove any image reference from the terminal draft. Its file expires at \(Self.formattedExpiry(expiry)). Check the session and remove any unsent reference before uploading again."
        }
        return "Clearing this status does not remove any image reference from the terminal draft. Check the session and remove any unsent reference before uploading again."
    }

    static func formattedExpiry(_ isoTimestamp: String) -> String {
        let style = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        guard let date = try? style.parse(isoTimestamp) else { return isoTimestamp }
        return date.formatted(date: .abbreviated, time: .shortened)
    }

    static func formatBytes(_ bytes: Int) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        if bytes < 1024 * 1024 { return String(format: "%.1f KiB", Double(bytes) / 1024.0) }
        return String(format: "%.1f MiB", Double(bytes) / (1024.0 * 1024.0))
    }
}
