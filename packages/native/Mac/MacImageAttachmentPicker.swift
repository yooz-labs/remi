import AppKit
import PhotosUI
import RemiKit
import RemiUI
import SwiftUI
import UniformTypeIdentifiers

/// Session-scoped direct Claude image attachment bridge handed from `MacLiveRootView`
/// to `MacSessionDetail` (#1313, #1641). Captures a live admission token before reading
/// provider, pasteboard, drop, or user-selected file bytes; registers load tasks for
/// synchronous cancellation on retirement; and requires that exact token when staging.
struct MacSessionImageAttachment {
    var machineID: String
    var sessionID: String
    var state: ImageAttachmentState
    var unavailableReason: String?
    var canSendImageOnly: Bool
    var onBeginSelection: @MainActor () -> ImageAttachmentAdmissionResult
    var onRegisterProviderTask: @MainActor (ImageAttachmentAdmissionToken, Task<Void, Never>) -> Void
    var onReleaseSelection: @MainActor (ImageAttachmentAdmissionToken) -> Void
    var onStageWithToken: @MainActor (ImageAttachmentAdmissionToken, Data, UTType?) async -> Void
    var onCancel: () async -> Void
    var onAddToDraft: () async -> Void
    var onClearStatus: (Bool) async -> Void

    init(
        machineID: String = "",
        sessionID: String = "",
        state: ImageAttachmentState = .idle,
        unavailableReason: String? = nil,
        canSendImageOnly: Bool = false,
        onBeginSelection: @escaping @MainActor () -> ImageAttachmentAdmissionResult = {
            .blocked("Image attachments are unavailable for this session.")
        },
        onRegisterProviderTask: @escaping @MainActor (ImageAttachmentAdmissionToken, Task<Void, Never>) -> Void = { _, task in
            task.cancel()
        },
        onReleaseSelection: @escaping @MainActor (ImageAttachmentAdmissionToken) -> Void = { _ in },
        onStageWithToken: @escaping @MainActor (ImageAttachmentAdmissionToken, Data, UTType?) async -> Void = { _, _, _ in },
        onCancel: @escaping () async -> Void = {},
        onAddToDraft: @escaping () async -> Void = {},
        onClearStatus: @escaping (Bool) async -> Void = { _ in }
    ) {
        self.machineID = machineID
        self.sessionID = sessionID
        self.state = state
        self.unavailableReason = unavailableReason
        self.canSendImageOnly = canSendImageOnly
        self.onBeginSelection = onBeginSelection
        self.onRegisterProviderTask = onRegisterProviderTask
        self.onReleaseSelection = onReleaseSelection
        self.onStageWithToken = onStageWithToken
        self.onCancel = onCancel
        self.onAddToDraft = onAddToDraft
        self.onClearStatus = onClearStatus
    }

    var targetKey: RemiSessionKey {
        RemiSessionKey(machineID: machineID, sessionID: sessionID)
    }

    var canAcceptNewInput: Bool {
        unavailableReason == nil && !state.isInFlight && state.canStartNewSelection
    }
}

/// Explicit macOS PhotosPicker, user-selected read-only file picker (J11), explicit drag-and-drop,
/// and Pasteboard image entry (#1313, #1641).
///
/// Every input path captures a store admission token before reading untrusted bytes, enforces
/// `RemiImageNormalizer.maxRawInputBytes`, never retains or transmits file paths or filesystem
/// metadata, and hands raw bytes through the shared private bounded image owner.
struct MacImageAttachmentPickerModifier: ViewModifier {
    let attachment: MacSessionImageAttachment?
    let allowsDrop: Bool
    @Binding var presentingPhotoPicker: Bool
    @Binding var presentingFilePicker: Bool
    @Binding var localErrorMessage: String?

    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var activeToken: ImageAttachmentAdmissionToken?
    @State private var isDropTargeted = false

    private static let allowedFileTypes: [UTType] = [.png, .jpeg, .heic, .heif]
    private static let dropTypes: [UTType] = [.png, .jpeg, .heic, .heif, .tiff, .image, .fileURL]

    func body(content: Content) -> some View {
        content
            .photosPicker(
                isPresented: $presentingPhotoPicker,
                selection: $selectedPhotoItem,
                matching: .images,
                preferredItemEncoding: .compatible
            )
            .onChange(of: selectedPhotoItem) { _, item in
                guard let item else { return }
                selectedPhotoItem = nil
                handlePickedPhoto(item)
            }
            .fileImporter(
                isPresented: $presentingFilePicker,
                allowedContentTypes: Self.allowedFileTypes,
                allowsMultipleSelection: false
            ) { result in
                handlePickedFile(result)
            }
            .onDrop(of: Self.dropTypes, isTargeted: $isDropTargeted) { providers in
                handleDroppedProviders(providers)
            }
            .overlay {
                if allowsDrop && isDropTargeted && attachment?.canAcceptNewInput == true {
                    MacImageDropOverlay()
                }
            }
            .onChange(of: attachment?.targetKey) { _, _ in
                releaseActiveToken()
                isDropTargeted = false
            }
            .onDisappear {
                releaseActiveToken()
                isDropTargeted = false
            }
            .alert(
                "Could not load image",
                isPresented: Binding(
                    get: { localErrorMessage != nil },
                    set: { if !$0 { localErrorMessage = nil } }
                )
            ) {
                Button("OK", role: .cancel) { localErrorMessage = nil }
            } message: {
                Text(localErrorMessage ?? "")
            }
    }

    @MainActor
    private func releaseActiveToken() {
        if let token = activeToken {
            activeToken = nil
            attachment?.onReleaseSelection(token)
        }
    }

    // MARK: PhotosPicker

    @MainActor
    private func handlePickedPhoto(_ item: PhotosPickerItem) {
        guard let attachment else {
            localErrorMessage = "Image attachments are unavailable for this session."
            return
        }
        let token: ImageAttachmentAdmissionToken
        switch attachment.onBeginSelection() {
        case .blocked(let reason):
            localErrorMessage = reason
            return
        case .admitted(let admitted):
            token = admitted
        }
        activeToken = token
        let contentType = item.supportedContentTypes.first
        let loadTask = Task { @MainActor in
            defer {
                if activeToken == token { activeToken = nil }
            }
            do {
                try Task.checkCancellation()
                guard let data = try await item.loadTransferable(type: Data.self) else {
                    attachment.onReleaseSelection(token)
                    localErrorMessage = "Could not load the selected photo. Choose a PNG, JPEG, or HEIC image."
                    return
                }
                try Task.checkCancellation()
                guard data.count <= RemiImageNormalizer.maxRawInputBytes else {
                    attachment.onReleaseSelection(token)
                    localErrorMessage = RemiImageNormalizer.Failure.tooLarge.userMessage
                    return
                }
                await attachment.onStageWithToken(token, data, contentType)
            } catch is CancellationError {
                attachment.onReleaseSelection(token)
                return
            } catch {
                attachment.onReleaseSelection(token)
                localErrorMessage = "Could not load the selected photo. Try choosing another image."
            }
        }
        attachment.onRegisterProviderTask(token, loadTask)
    }

    // MARK: User-Selected Read-Only File Picker (J11)

    @MainActor
    private func handlePickedFile(_ result: Result<[URL], Error>) {
        guard let attachment else {
            localErrorMessage = "Image attachments are unavailable for this session."
            return
        }
        switch result {
        case .failure(let error):
            let nsError = error as NSError
            if nsError.domain == NSCocoaErrorDomain && nsError.code == NSUserCancelledError {
                return
            }
            localErrorMessage = "Could not open the selected file. Choose a PNG, JPEG, or HEIC image."
        case .success(let urls):
            guard let url = urls.first else { return }
            let token: ImageAttachmentAdmissionToken
            switch attachment.onBeginSelection() {
            case .blocked(let reason):
                localErrorMessage = reason
                return
            case .admitted(let admitted):
                token = admitted
            }
            activeToken = token
            let loadTask = Task { @MainActor in
                defer {
                    if activeToken == token { activeToken = nil }
                }
                do {
                    try Task.checkCancellation()
                    let loaded = try await Self.readScopedFileBounded(url: url, allowTIFFConversion: false)
                    try Task.checkCancellation()
                    await attachment.onStageWithToken(token, loaded.data, loaded.type)
                } catch let failure as RemiImageNormalizer.Failure {
                    attachment.onReleaseSelection(token)
                    localErrorMessage = failure.userMessage
                } catch is CancellationError {
                    attachment.onReleaseSelection(token)
                    return
                } catch {
                    attachment.onReleaseSelection(token)
                    localErrorMessage = "Could not read the selected file. Choose a PNG, JPEG, or HEIC image."
                }
            }
            attachment.onRegisterProviderTask(token, loadTask)
        }
    }

    // MARK: Explicit Drag-and-Drop

    @MainActor
    private func handleDroppedProviders(_ providers: [NSItemProvider]) -> Bool {
        guard allowsDrop, let attachment else { return false }
        if let reason = attachment.unavailableReason {
            localErrorMessage = reason
            return false
        }
        guard !providers.isEmpty else { return false }
        guard providers.count == 1, let provider = providers.first else {
            localErrorMessage = "Drop one image at a time."
            return false
        }
        guard attachment.canAcceptNewInput else {
            localErrorMessage = "Finish or clear the current image attachment first."
            return false
        }

        let token: ImageAttachmentAdmissionToken
        switch attachment.onBeginSelection() {
        case .blocked(let reason):
            localErrorMessage = reason
            return false
        case .admitted(let admitted):
            token = admitted
        }
        activeToken = token
        let box = UncheckedSendableProvider(provider: provider)
        let loadTask = Task { @MainActor in
            defer {
                if activeToken == token { activeToken = nil }
            }
            do {
                try Task.checkCancellation()
                let loaded = try await Self.readDroppedProviderBounded(box)
                try Task.checkCancellation()
                await attachment.onStageWithToken(token, loaded.data, loaded.type)
            } catch let failure as RemiImageNormalizer.Failure {
                attachment.onReleaseSelection(token)
                localErrorMessage = failure.userMessage
            } catch is CancellationError {
                attachment.onReleaseSelection(token)
                return
            } catch {
                attachment.onReleaseSelection(token)
                localErrorMessage = "Could not read the dropped image. Drop a PNG, JPEG, or HEIC image."
            }
        }
        attachment.onRegisterProviderTask(token, loadTask)
        return true
    }

    /// Reads either a direct image representation or a drag-granted file URL from an explicit drop,
    /// enforcing the hard raw byte bound off the main actor.
    private static func readDroppedProviderBounded(
        _ box: UncheckedSendableProvider
    ) async throws -> (data: Data, type: UTType?) {
        let preferredDirectTypes: [UTType] = [.png, .jpeg, .heic, .heif, .tiff]
        for type in preferredDirectTypes where box.provider.hasItemConformingToTypeIdentifier(type.identifier) {
            return try await loadBoundedRepresentation(box: box, type: type)
        }
        if box.provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            let url = try await loadGrantedDropFileURL(box: box)
            return try await readScopedFileBounded(url: url, allowTIFFConversion: true)
        }
        throw RemiImageNormalizer.Failure.unsupportedFormat
    }

    private static func loadBoundedRepresentation(
        box: UncheckedSendableProvider,
        type: UTType
    ) async throws -> (data: Data, type: UTType?) {
        try await withCheckedThrowingContinuation { continuation in
            _ = box.provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }
                guard let url else {
                    continuation.resume(throwing: RemiImageNormalizer.Failure.corruptImage)
                    return
                }
                do {
                    let data = try Self.readURLSynchronouslyBounded(url: url)
                    if type.conforms(to: .tiff) {
                        let png = try Self.convertTIFFToPNG(data)
                        continuation.resume(returning: (png, .png))
                    } else {
                        continuation.resume(returning: (data, type))
                    }
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func loadGrantedDropFileURL(box: UncheckedSendableProvider) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            box.provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, error in
                if let error {
                    continuation.resume(throwing: error)
                    return
                }
                if let url = item as? URL {
                    continuation.resume(returning: url)
                } else if let data = item as? Data, let url = URL(dataRepresentation: data, relativeTo: nil) {
                    continuation.resume(returning: url)
                } else if let text = item as? String, let url = URL(string: text), url.isFileURL {
                    continuation.resume(returning: url)
                } else {
                    continuation.resume(throwing: RemiImageNormalizer.Failure.unsupportedFormat)
                }
            }
        }
    }

    // MARK: Bounded Security-Scoped File Reader

    /// Reads a user-selected or drag-granted security-scoped file with a hard byte bound off the
    /// main actor. Does not retain or transmit the file path, filename, or filesystem timestamps.
    private static func readScopedFileBounded(
        url: URL,
        allowTIFFConversion: Bool
    ) async throws -> (data: Data, type: UTType?) {
        let reader = Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }

            let values = try url.resourceValues(forKeys: [.isRegularFileKey, .contentTypeKey])
            guard values.isRegularFile == true else {
                throw RemiImageNormalizer.Failure.unsupportedFormat
            }
            let detectedType = values.contentType ?? UTType(filenameExtension: url.pathExtension)
            guard let detectedType else {
                throw RemiImageNormalizer.Failure.unsupportedFormat
            }
            let isDirectSupported = detectedType.conforms(to: .png)
                || detectedType.conforms(to: .jpeg)
                || detectedType.conforms(to: .heic)
                || detectedType.conforms(to: .heif)
            let isTIFF = allowTIFFConversion && detectedType.conforms(to: .tiff)
            guard isDirectSupported || isTIFF else {
                throw RemiImageNormalizer.Failure.unsupportedFormat
            }

            let collected = try Self.readURLSynchronouslyBounded(url: url)
            if isTIFF {
                let png = try Self.convertTIFFToPNG(collected)
                return (png, UTType.png)
            }
            return (collected, detectedType)
        }
        return try await withTaskCancellationHandler {
            try await reader.value
        } onCancel: {
            reader.cancel()
        }
    }

    nonisolated private static func readURLSynchronouslyBounded(url: URL) throws -> Data {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let limit = RemiImageNormalizer.maxRawInputBytes
        var collected = Data()
        while true {
            try Task.checkCancellation()
            let remaining = limit - collected.count + 1
            let chunkSize = min(65_536, remaining)
            guard let chunk = try handle.read(upToCount: chunkSize), !chunk.isEmpty else {
                break
            }
            if collected.count + chunk.count > limit {
                throw RemiImageNormalizer.Failure.tooLarge
            }
            collected.append(chunk)
        }
        guard !collected.isEmpty else { throw RemiImageNormalizer.Failure.empty }
        return collected
    }

    nonisolated private static func convertTIFFToPNG(_ tiffData: Data) throws -> Data {
        guard tiffData.count <= RemiImageNormalizer.maxRawInputBytes else {
            throw RemiImageNormalizer.Failure.tooLarge
        }
        guard let rep = NSBitmapImageRep(data: tiffData),
              let pngData = rep.representation(using: .png, properties: [:]),
              !pngData.isEmpty
        else {
            throw RemiImageNormalizer.Failure.corruptImage
        }
        guard pngData.count <= RemiImageNormalizer.maxRawInputBytes else {
            throw RemiImageNormalizer.Failure.tooLarge
        }
        return pngData
    }

    // MARK: Explicit Pasteboard Read

    enum PasteboardImageRead {
        case image(data: Data, type: UTType?)
        case unavailable(String)
    }

    /// Explicit paste action reading raw image bytes from `NSPasteboard` when admitted.
    /// Requires in-memory image data on the clipboard; never reads file URLs silently.
    @MainActor
    static func readPasteboardImage(from pasteboard: NSPasteboard = .general) -> PasteboardImageRead {
        let preferredTypes: [UTType] = [.png, .jpeg, .heic, .heif]
        for type in preferredTypes {
            let pbType = NSPasteboard.PasteboardType(type.identifier)
            if let data = pasteboard.data(forType: pbType), !data.isEmpty {
                if data.count > RemiImageNormalizer.maxRawInputBytes {
                    return .unavailable(RemiImageNormalizer.Failure.tooLarge.userMessage)
                }
                return .image(data: data, type: type)
            }
        }
        if let tiffData = pasteboard.data(forType: .tiff), !tiffData.isEmpty {
            do {
                let pngData = try convertTIFFToPNG(tiffData)
                return .image(data: pngData, type: .png)
            } catch let failure as RemiImageNormalizer.Failure {
                return .unavailable(failure.userMessage)
            } catch {
                return .unavailable(RemiImageNormalizer.Failure.corruptImage.userMessage)
            }
        }
        return .unavailable("No PNG, JPEG, or HEIC image is on the clipboard.")
    }
}

private struct UncheckedSendableProvider: @unchecked Sendable {
    let provider: NSItemProvider
}

private struct MacImageDropOverlay: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: RemiTheme.Radius.card)
                .fill(reduceTransparency ? AnyShapeStyle(.background.opacity(0.92)) : AnyShapeStyle(.regularMaterial))
            RoundedRectangle(cornerRadius: RemiTheme.Radius.card)
                .stroke(RemiTheme.Color.attention, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
            VStack(spacing: RemiTheme.Spacing.xs) {
                Image(systemName: "photo.badge.plus")
                    .font(.largeTitle)
                    .foregroundStyle(RemiTheme.Color.attention)
                    .accessibilityHidden(true)
                Text("Drop image to stage for Claude")
                    .font(.headline)
                Text("Staged privately before adding to the draft.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .padding(RemiTheme.Spacing.l)
        }
        .padding(RemiTheme.Spacing.m)
        .allowsHitTesting(false)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Drop image to stage for Claude")
    }
}

extension View {
    func macImageAttachmentPickers(
        attachment: MacSessionImageAttachment?,
        allowsDrop: Bool,
        presentingPhotoPicker: Binding<Bool>,
        presentingFilePicker: Binding<Bool>,
        localErrorMessage: Binding<String?>
    ) -> some View {
        modifier(MacImageAttachmentPickerModifier(
            attachment: attachment,
            allowsDrop: allowsDrop,
            presentingPhotoPicker: presentingPhotoPicker,
            presentingFilePicker: presentingFilePicker,
            localErrorMessage: localErrorMessage
        ))
    }
}
