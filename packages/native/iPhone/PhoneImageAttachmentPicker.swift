import PhotosUI
import RemiKit
import RemiUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Session-scoped direct Claude image attachment bridge handed from `PhoneLiveRootView`
/// to `SessionScreen` (#1313). Captures a live admission token before reading OS provider bytes,
/// registers provider load tasks for synchronous cancellation on retirement, and requires that
/// exact token when staging.
struct SessionImageAttachment {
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
}

/// Explicit iOS/iPadOS PhotosPicker, Files importer and Pasteboard image entry (#1313).
/// Keeps provider inputs private until validation and explicit Add, never reads or transmits
/// filesystem metadata, and preserves text drafts and pending approvals on cancel or error.
struct PhoneImageAttachmentPickerModifier: ViewModifier {
    let attachment: SessionImageAttachment?
    @Binding var presentingPhotoPicker: Bool
    @Binding var presentingFilePicker: Bool
    @Binding var localErrorMessage: String?
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var activeToken: ImageAttachmentAdmissionToken?

    private static let allowedFileTypes: [UTType] = [.png, .jpeg, .heic, .heif]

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
            .onDisappear {
                if let token = activeToken {
                    activeToken = nil
                    attachment?.onReleaseSelection(token)
                }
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
    private func handlePickedPhoto(_ item: PhotosPickerItem) {
        guard let attachment else {
            localErrorMessage = "Image attachments are unavailable for this session."
            return
        }
        // Capture a live admission token from the store BEFORE reading provider bytes.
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
            // Capture a live admission token BEFORE opening the security-scoped file.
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
                    let loaded = try await Self.readScopedFileBounded(url: url)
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

    /// Reads a user-granted security-scoped file with a hard byte bound off the main actor.
    /// Does not retain or transmit the file path, name or filesystem timestamps.
    private static func readScopedFileBounded(url: URL) async throws -> (data: Data, type: UTType?) {
        let reader = Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let type = UTType(filenameExtension: url.pathExtension)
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
            return (collected, type)
        }
        return try await withTaskCancellationHandler {
            try await reader.value
        } onCancel: {
            reader.cancel()
        }
    }

    enum PasteboardImageRead {
        case image(data: Data, type: UTType?)
        case unavailable(String)
    }

    /// Explicit paste action reading raw image bytes from UIPasteboard when admitted.
    @MainActor
    static func readPasteboardImage() -> PasteboardImageRead {
        let pasteboard = UIPasteboard.general
        let preferredTypes: [UTType] = [.png, .jpeg, .heic, .heif]
        for type in preferredTypes {
            if let data = pasteboard.data(forPasteboardType: type.identifier), !data.isEmpty {
                if data.count > RemiImageNormalizer.maxRawInputBytes {
                    return .unavailable(RemiImageNormalizer.Failure.tooLarge.userMessage)
                }
                return .image(data: data, type: type)
            }
        }
        if let image = pasteboard.image, let pngData = image.pngData(), !pngData.isEmpty {
            if pngData.count > RemiImageNormalizer.maxRawInputBytes {
                return .unavailable(RemiImageNormalizer.Failure.tooLarge.userMessage)
            }
            return .image(data: pngData, type: .png)
        }
        return .unavailable("No PNG, JPEG, or HEIC image is on the clipboard.")
    }
}

extension View {
    func phoneImageAttachmentPickers(
        attachment: SessionImageAttachment?,
        presentingPhotoPicker: Binding<Bool>,
        presentingFilePicker: Binding<Bool>,
        localErrorMessage: Binding<String?>
    ) -> some View {
        modifier(PhoneImageAttachmentPickerModifier(
            attachment: attachment,
            presentingPhotoPicker: presentingPhotoPicker,
            presentingFilePicker: presentingFilePicker,
            localErrorMessage: localErrorMessage
        ))
    }
}
