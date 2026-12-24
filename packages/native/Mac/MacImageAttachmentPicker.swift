import AppKit
import os
import PhotosUI
import RemiKit
import RemiUI
import SwiftUI
import UniformTypeIdentifiers

/// Session-scoped direct Claude image attachment bridge handed from `MacLiveRootView`
/// to `MacSessionDetail` (#1313, #1641). Carries route-qualified identity, displayed-session
/// revalidation, revocable gesture-time admissions, and session-scoped staging retirement.
struct MacSessionImageAttachment {
    var route: RemiSessionPaneRoute
    var state: ImageAttachmentState
    var unavailableReason: String?
    var canSendImageOnly: Bool
    var isDisplayed: @MainActor (_ machineID: String, _ sessionID: String) -> Bool
    var onBeginSelection: @MainActor () -> ImageAttachmentAdmissionResult
    var onRegisterProviderTask: @MainActor (ImageAttachmentAdmissionToken, Task<Void, Never>) -> Void
    var onReleaseSelection: @MainActor (ImageAttachmentAdmissionToken) -> Void
    var onStageWithToken: @MainActor (ImageAttachmentAdmissionToken, Data, UTType?) async -> Void
    var imagePhaseForRoute: @MainActor (RemiSessionPaneRoute) -> ImageAttachmentState.Phase
    var onRetireInFlightStaging: @MainActor (RemiSessionPaneRoute) -> Void
    var onCancel: () async -> Void
    var onAddToDraft: () async -> Void
    var onClearStatus: (Bool) async -> Void

    init(
        route: RemiSessionPaneRoute = RemiSessionPaneRoute(machineID: "", sessionID: "", routeGeneration: nil),
        state: ImageAttachmentState = .idle,
        unavailableReason: String? = nil,
        canSendImageOnly: Bool = false,
        isDisplayed: @escaping @MainActor (_ machineID: String, _ sessionID: String) -> Bool = { _, _ in false },
        onBeginSelection: @escaping @MainActor () -> ImageAttachmentAdmissionResult = {
            .blocked("Image attachments are unavailable for this session.")
        },
        onRegisterProviderTask: @escaping @MainActor (ImageAttachmentAdmissionToken, Task<Void, Never>) -> Void = { _, task in
            task.cancel()
        },
        onReleaseSelection: @escaping @MainActor (ImageAttachmentAdmissionToken) -> Void = { _ in },
        onStageWithToken: @escaping @MainActor (ImageAttachmentAdmissionToken, Data, UTType?) async -> Void = { _, _, _ in },
        imagePhaseForRoute: @escaping @MainActor (RemiSessionPaneRoute) -> ImageAttachmentState.Phase = { _ in .idle },
        onRetireInFlightStaging: @escaping @MainActor (RemiSessionPaneRoute) -> Void = { _ in },
        onCancel: @escaping () async -> Void = {},
        onAddToDraft: @escaping () async -> Void = {},
        onClearStatus: @escaping (Bool) async -> Void = { _ in }
    ) {
        self.route = route
        self.state = state
        self.unavailableReason = unavailableReason
        self.canSendImageOnly = canSendImageOnly
        self.isDisplayed = isDisplayed
        self.onBeginSelection = onBeginSelection
        self.onRegisterProviderTask = onRegisterProviderTask
        self.onReleaseSelection = onReleaseSelection
        self.onStageWithToken = onStageWithToken
        self.imagePhaseForRoute = imagePhaseForRoute
        self.onRetireInFlightStaging = onRetireInFlightStaging
        self.onCancel = onCancel
        self.onAddToDraft = onAddToDraft
        self.onClearStatus = onClearStatus
    }

    var machineID: String { route.machineID }
    var sessionID: String { route.sessionID }
    var targetKey: RemiSessionKey { route.sessionKey }

    var canAcceptNewInput: Bool {
        unavailableReason == nil && !state.isInFlight && state.canStartNewSelection
    }
}

/// Explicit macOS PhotosPicker, user-selected read-only file picker (J11), explicit drag-and-drop,
/// and Pasteboard image entry (#1313, #1641).
///
/// All four input paths route through `RemiMacPaneSessionCoordinator`:
/// - Capture `(machineID, sessionID, routeGeneration, revocableAdmission)` AT THE GESTURE.
/// - Read files via `RemiBoundedImageFileReader` (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `fstat`
///   `S_IFREG` + size ceiling before reading), PhotosPicker via `FileRepresentation`, drops via
///   synchronous provider `loadFileRepresentation` inside `onDrop` (never ungranted file URLs),
///   and Pasteboard by inspecting advertised types before reading bytes.
/// - Cleanly reject TIFF without unbounded bitmap or main-actor raster allocation.
/// - Recheck the displayed `(machineID, sessionID)` and captured route at handoff.
struct MacImageAttachmentPickerModifier: ViewModifier {
    let attachment: MacSessionImageAttachment?
    let coordinator: RemiMacPaneSessionCoordinator
    let allowsDrop: Bool
    @Binding var photoPickerPresentationID: UUID?
    @Binding var filePickerPresentationID: UUID?
    @Binding var localErrorMessage: String?

    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var lastPhotoPresentationID: UUID?
    @State private var lastFilePresentationID: UUID?
    @State private var isDropTargeted = false

    private static let allowedFileTypes: [UTType] = [.png, .jpeg, .heic, .heif]
    private static let dropTypes: [UTType] = [.png, .jpeg, .heic, .heif, .tiff, .image]

    private var photoPickerIsPresentedBinding: Binding<Bool> {
        Binding(
            get: { photoPickerPresentationID != nil },
            set: { isPresented in
                if !isPresented {
                    guard let dismissedID = photoPickerPresentationID else { return }
                    lastPhotoPresentationID = dismissedID
                    photoPickerPresentationID = nil
                    schedulePhotoPickerDismissCleanup(presentationID: dismissedID)
                }
            }
        )
    }

    private var photoSelectionBinding: Binding<PhotosPickerItem?> {
        let activeID = photoPickerPresentationID
        return Binding(
            get: { selectedPhotoItem },
            set: { newItem in
                selectedPhotoItem = nil
                guard let newItem else { return }
                let presentationID = activeID ?? lastPhotoPresentationID
                if lastPhotoPresentationID == presentationID {
                    lastPhotoPresentationID = nil
                }
                if photoPickerPresentationID == presentationID {
                    photoPickerPresentationID = nil
                }
                guard let presentationID else { return }
                handlePickedPhoto(newItem, presentationID: presentationID)
            }
        )
    }

    private var filePickerIsPresentedBinding: Binding<Bool> {
        Binding(
            get: { filePickerPresentationID != nil },
            set: { isPresented in
                if !isPresented {
                    if let activeID = filePickerPresentationID {
                        lastFilePresentationID = activeID
                    }
                    filePickerPresentationID = nil
                }
            }
        )
    }

    func body(content: Content) -> some View {
        let activeFileID = filePickerPresentationID
        content
            .photosPicker(
                isPresented: photoPickerIsPresentedBinding,
                selection: photoSelectionBinding,
                matching: .images,
                preferredItemEncoding: .compatible
            )
            .onChange(of: photoPickerPresentationID, initial: true) { _, newID in
                if let newID {
                    lastPhotoPresentationID = newID
                }
            }
            .fileImporter(
                isPresented: filePickerIsPresentedBinding,
                allowedContentTypes: Self.allowedFileTypes,
                allowsMultipleSelection: false,
                onCompletion: { result in
                    let presentationID = activeFileID ?? lastFilePresentationID
                    if lastFilePresentationID == presentationID {
                        lastFilePresentationID = nil
                    }
                    if filePickerPresentationID == presentationID {
                        filePickerPresentationID = nil
                    }
                    guard let presentationID else { return }
                    handlePickedFile(result, presentationID: presentationID)
                },
                onCancellation: {
                    let presentationID = activeFileID ?? lastFilePresentationID
                    if lastFilePresentationID == presentationID {
                        lastFilePresentationID = nil
                    }
                    if filePickerPresentationID == presentationID {
                        filePickerPresentationID = nil
                    }
                    guard let presentationID, let attachment else { return }
                    coordinator.releaseUnclaimedPickerAdmission(
                        presentationID: presentationID,
                        kind: .filePicker,
                        releaseAdmission: attachment.onReleaseSelection
                    )
                }
            )
            .onChange(of: filePickerPresentationID, initial: true) { _, newID in
                if let newID {
                    lastFilePresentationID = newID
                }
            }
            .onDrop(of: Self.dropTypes, isTargeted: $isDropTargeted) { providers in
                handleDroppedProviders(providers)
            }
            .overlay {
                if allowsDrop && isDropTargeted && attachment?.canAcceptNewInput == true {
                    MacImageDropOverlay()
                }
            }
            .onChange(of: attachment?.route) { _, _ in
                isDropTargeted = false
                lastPhotoPresentationID = nil
                lastFilePresentationID = nil
            }
            .onDisappear {
                isDropTargeted = false
                lastPhotoPresentationID = nil
                lastFilePresentationID = nil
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

    // MARK: Gesture-Time Entry Points (Photo, File, Paste)

    @MainActor
    static func beginPhotoPicker(
        attachment: MacSessionImageAttachment,
        coordinator: RemiMacPaneSessionCoordinator,
        photoPickerPresentationID: Binding<UUID?>,
        localErrorMessage: Binding<String?>
    ) {
        let presentationID = UUID()
        switch coordinator.beginImageGesture(
            kind: .photoPicker,
            route: attachment.route,
            presentationID: presentationID,
            isDisplayed: attachment.isDisplayed,
            beginSelection: attachment.onBeginSelection
        ) {
        case .blocked(let reason):
            localErrorMessage.wrappedValue = reason
        case .admitted:
            photoPickerPresentationID.wrappedValue = presentationID
        }
    }

    @MainActor
    static func beginFilePicker(
        attachment: MacSessionImageAttachment,
        coordinator: RemiMacPaneSessionCoordinator,
        filePickerPresentationID: Binding<UUID?>,
        localErrorMessage: Binding<String?>
    ) {
        let presentationID = UUID()
        switch coordinator.beginImageGesture(
            kind: .filePicker,
            route: attachment.route,
            presentationID: presentationID,
            isDisplayed: attachment.isDisplayed,
            beginSelection: attachment.onBeginSelection
        ) {
        case .blocked(let reason):
            localErrorMessage.wrappedValue = reason
        case .admitted:
            filePickerPresentationID.wrappedValue = presentationID
        }
    }

    /// Explicit paste entry (both menu action and Command-V) routed through the shared
    /// session-scoped admission and retirement coordinator. Inspects advertised pasteboard
    /// types before reading any bytes and reads image bytes once off the main actor.
    @MainActor
    static func beginPasteImage(
        attachment: MacSessionImageAttachment,
        coordinator: RemiMacPaneSessionCoordinator,
        pasteboard: NSPasteboard = .general,
        localErrorMessage: Binding<String?>
    ) {
        let admission: RemiMacCapturedImageAdmission
        switch coordinator.beginImageGesture(
            kind: .paste,
            route: attachment.route,
            isDisplayed: attachment.isDisplayed,
            beginSelection: attachment.onBeginSelection
        ) {
        case .blocked(let reason):
            localErrorMessage.wrappedValue = reason
            return
        case .admitted(let captured):
            admission = captured
        }

        switch RemiImagePastePolicy.inspectMacPasteboard(pasteboard) {
        case .unavailable(let message):
            coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
            localErrorMessage.wrappedValue = message
            return
        case .tiffUnsupported:
            coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
            localErrorMessage.wrappedValue = RemiBoundedImageFileReader.Failure.tiffUnsupported.userMessage
            return
        case .supported(let pbTypeRaw, _, let pbNameRaw, let expectedChangeCount):
            let loadTask = Task { @MainActor in
                do {
                    try Task.checkCancellation()
                    let reader = Task.detached(priority: .userInitiated) {
                        try RemiImagePastePolicy.readInspectedMacPasteboardImage(
                            pasteboardNameRawValue: pbNameRaw,
                            pasteboardTypeRawValue: pbTypeRaw,
                            expectedChangeCount: expectedChangeCount
                        )
                    }
                    let loaded = try await withTaskCancellationHandler {
                        try await reader.value
                    } onCancel: {
                        reader.cancel()
                    }
                    try Task.checkCancellation()
                    await coordinator.handoffImage(
                        admission: admission,
                        data: loaded.data,
                        contentType: loaded.contentType,
                        isDisplayed: attachment.isDisplayed,
                        releaseAdmission: attachment.onReleaseSelection,
                        stage: attachment.onStageWithToken
                    )
                } catch is CancellationError {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                } catch let failure as RemiBoundedImageFileReader.Failure {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                    localErrorMessage.wrappedValue = failure.userMessage
                } catch let failure as RemiImageNormalizer.Failure {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                    localErrorMessage.wrappedValue = failure.userMessage
                } catch {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                    localErrorMessage.wrappedValue = "Could not read the pasted image. Copy a PNG, JPEG, or HEIC image."
                }
            }
            coordinator.registerImageLoadTask(
                loadTask,
                for: admission,
                registerOnStore: attachment.onRegisterProviderTask,
                releaseAdmission: attachment.onReleaseSelection
            )
        }
    }

    @MainActor
    private func schedulePhotoPickerDismissCleanup(presentationID: UUID) {
        Task { @MainActor in
            if lastPhotoPresentationID == presentationID {
                lastPhotoPresentationID = nil
            }
            guard let attachment else { return }
            coordinator.releaseUnclaimedPickerAdmission(
                presentationID: presentationID,
                kind: .photoPicker,
                releaseAdmission: attachment.onReleaseSelection
            )
        }
    }

    // MARK: PhotosPicker (Bounded FileRepresentation)

    @MainActor
    private func handlePickedPhoto(_ item: PhotosPickerItem, presentationID: UUID) {
        guard let attachment else { return }
        // Require the exact presentation-bound admission captured when the user opened the picker.
        guard let admission = coordinator.claimPendingPickerAdmission(
            presentationID: presentationID,
            kind: .photoPicker,
            route: attachment.route
        ) else { return }

        let loadTask = Task { @MainActor in
            do {
                try Task.checkCancellation()
                guard let transferred = try await item.loadTransferable(type: BoundedPhotoFileTransfer.self) else {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                    localErrorMessage = "Could not load the selected photo. Choose a PNG, JPEG, or HEIC image."
                    return
                }
                try Task.checkCancellation()
                await coordinator.handoffImage(
                    admission: admission,
                    data: transferred.data,
                    contentType: transferred.contentType,
                    isDisplayed: attachment.isDisplayed,
                    releaseAdmission: attachment.onReleaseSelection,
                    stage: attachment.onStageWithToken
                )
            } catch is CancellationError {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
            } catch let failure as RemiBoundedImageFileReader.Failure {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                localErrorMessage = failure.userMessage
            } catch let failure as RemiImageNormalizer.Failure {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                localErrorMessage = failure.userMessage
            } catch {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                localErrorMessage = "Could not load the selected photo. Choose a PNG, JPEG, or HEIC image."
            }
        }
        coordinator.registerImageLoadTask(
            loadTask,
            for: admission,
            registerOnStore: attachment.onRegisterProviderTask,
            releaseAdmission: attachment.onReleaseSelection
        )
    }

    // MARK: User-Selected Read-Only File Picker (J11)

    @MainActor
    private func handlePickedFile(_ result: Result<[URL], Error>, presentationID: UUID) {
        guard let attachment else { return }
        // Require the exact presentation-bound admission captured when the user opened the file picker.
        guard let admission = coordinator.claimPendingPickerAdmission(
            presentationID: presentationID,
            kind: .filePicker,
            route: attachment.route
        ) else { return }

        switch result {
        case .failure(let error):
            coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
            let nsError = error as NSError
            if nsError.domain == NSCocoaErrorDomain && nsError.code == NSUserCancelledError {
                return
            }
            localErrorMessage = "Could not open the selected file. Choose a PNG, JPEG, or HEIC image."
        case .success(let urls):
            guard let url = urls.first else {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                return
            }
            let loadTask = Task { @MainActor in
                do {
                    try Task.checkCancellation()
                    let reader = Task.detached(priority: .userInitiated) {
                        try RemiBoundedImageFileReader.readRegularFileBounded(
                            url: url,
                            requireSecurityScope: true
                        )
                    }
                    let loaded = try await withTaskCancellationHandler {
                        try await reader.value
                    } onCancel: {
                        reader.cancel()
                    }
                    try Task.checkCancellation()
                    await coordinator.handoffImage(
                        admission: admission,
                        data: loaded.data,
                        contentType: loaded.contentType,
                        isDisplayed: attachment.isDisplayed,
                        releaseAdmission: attachment.onReleaseSelection,
                        stage: attachment.onStageWithToken
                    )
                } catch is CancellationError {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                } catch let failure as RemiBoundedImageFileReader.Failure {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                    localErrorMessage = failure.userMessage
                } catch let failure as RemiImageNormalizer.Failure {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                    localErrorMessage = failure.userMessage
                } catch {
                    coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                    localErrorMessage = "Could not read the selected file. Choose a PNG, JPEG, or HEIC image."
                }
            }
            coordinator.registerImageLoadTask(
                loadTask,
                for: admission,
                registerOnStore: attachment.onRegisterProviderTask,
                releaseAdmission: attachment.onReleaseSelection
            )
        }
    }

    // MARK: Explicit Drag-and-Drop (Synchronous Provider Load Inside onDrop)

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

        let matchedType: UTType
        let directTypes: [UTType] = [.png, .jpeg, .heic, .heif]
        if let direct = directTypes.first(where: { provider.hasItemConformingToTypeIdentifier($0.identifier) }) {
            matchedType = direct
        } else if provider.hasItemConformingToTypeIdentifier(UTType.tiff.identifier) {
            localErrorMessage = RemiBoundedImageFileReader.Failure.tiffUnsupported.userMessage
            return false
        } else if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
            matchedType = .image
        } else {
            localErrorMessage = RemiImageNormalizer.Failure.unsupportedFormat.userMessage
            return false
        }

        let admission: RemiMacCapturedImageAdmission
        switch coordinator.beginImageGesture(
            kind: .drop,
            route: attachment.route,
            isDisplayed: attachment.isDisplayed,
            beginSelection: attachment.onBeginSelection
        ) {
        case .blocked(let reason):
            localErrorMessage = reason
            return false
        case .admitted(let captured):
            admission = captured
        }

        // Start provider-owned loadFileRepresentation SYNCHRONOUSLY inside onDrop before returning
        // true so the drag grant window stays open. Never deserialize ungranted fileURL paths.
        let bridge = SynchronousDropLoadBridge()
        let progress = provider.loadFileRepresentation(forTypeIdentifier: matchedType.identifier) { url, error in
            guard !bridge.isCancelled else { return }
            if let error {
                bridge.finish(.failure(error))
                return
            }
            guard let url else {
                bridge.finish(.failure(RemiImageNormalizer.Failure.corruptImage))
                return
            }
            do {
                let loaded = try RemiBoundedImageFileReader.readRegularFileBounded(
                    url: url,
                    requireSecurityScope: false
                )
                bridge.finish(.success(loaded))
            } catch {
                bridge.finish(.failure(error))
            }
        }
        bridge.attachProgress(progress)

        let loadTask = Task { @MainActor in
            do {
                try Task.checkCancellation()
                let loaded = try await bridge.value()
                try Task.checkCancellation()
                await coordinator.handoffImage(
                    admission: admission,
                    data: loaded.data,
                    contentType: loaded.contentType,
                    isDisplayed: attachment.isDisplayed,
                    releaseAdmission: attachment.onReleaseSelection,
                    stage: attachment.onStageWithToken
                )
            } catch is CancellationError {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
            } catch let failure as RemiBoundedImageFileReader.Failure {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                localErrorMessage = failure.userMessage
            } catch let failure as RemiImageNormalizer.Failure {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                localErrorMessage = failure.userMessage
            } catch {
                coordinator.releaseImageAdmission(admission, releaseAdmission: attachment.onReleaseSelection)
                localErrorMessage = "Could not read the dropped image. Drop a PNG, JPEG, or HEIC image."
            }
        }
        coordinator.registerImageLoadTask(
            loadTask,
            for: admission,
            registerOnStore: attachment.onRegisterProviderTask,
            releaseAdmission: attachment.onReleaseSelection
        )
        return true
    }
}

/// Transfers `PhotosPickerItem` through a temporary file instead of materializing unbounded
/// `Data` in memory, then reads the file through `RemiBoundedImageFileReader` (#1313, #1641).
private struct BoundedPhotoFileTransfer: Transferable, Sendable {
    let data: Data
    let contentType: UTType

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .png) { received in
            try Self.loadBounded(received.file)
        }
        FileRepresentation(importedContentType: .jpeg) { received in
            try Self.loadBounded(received.file)
        }
        FileRepresentation(importedContentType: .heic) { received in
            try Self.loadBounded(received.file)
        }
        FileRepresentation(importedContentType: .heif) { received in
            try Self.loadBounded(received.file)
        }
        FileRepresentation(importedContentType: .image) { received in
            try Self.loadBounded(received.file)
        }
    }

    private static func loadBounded(_ url: URL) throws -> BoundedPhotoFileTransfer {
        let loaded = try RemiBoundedImageFileReader.readRegularFileBounded(
            url: url,
            requireSecurityScope: false
        )
        return BoundedPhotoFileTransfer(data: loaded.data, contentType: loaded.contentType)
    }
}

/// Coordinates a synchronously-started `NSItemProvider.loadFileRepresentation` callback with
/// structured Swift concurrency cancellation so retirement aborts the `Progress` immediately.
private final class SynchronousDropLoadBridge: Sendable {
    private struct State: @unchecked Sendable {
        var cancelled = false
        var progress: Progress?
        var result: Result<RemiBoundedImageFileReader.LoadedImage, Error>?
        var continuation: CheckedContinuation<RemiBoundedImageFileReader.LoadedImage, Error>?
    }

    private let state = OSAllocatedUnfairLock(initialState: State())

    var isCancelled: Bool {
        state.withLock { $0.cancelled }
    }

    func attachProgress(_ progress: Progress) {
        let shouldCancel = state.withLock { current -> Bool in
            current.progress = progress
            return current.cancelled
        }
        if shouldCancel {
            progress.cancel()
        }
    }

    func finish(_ result: Result<RemiBoundedImageFileReader.LoadedImage, Error>) {
        let continuation = state.withLock { current -> CheckedContinuation<RemiBoundedImageFileReader.LoadedImage, Error>? in
            guard current.result == nil, !current.cancelled else { return nil }
            current.result = result
            let pending = current.continuation
            current.continuation = nil
            return pending
        }
        continuation?.resume(with: result)
    }

    func cancel() {
        let (progress, continuation) = state.withLock { current -> (Progress?, CheckedContinuation<RemiBoundedImageFileReader.LoadedImage, Error>?) in
            current.cancelled = true
            let prog = current.progress
            let pending = current.continuation
            current.continuation = nil
            return (prog, pending)
        }
        progress?.cancel()
        continuation?.resume(throwing: CancellationError())
    }

    func value() async throws -> RemiBoundedImageFileReader.LoadedImage {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let immediate = state.withLock { current -> Result<RemiBoundedImageFileReader.LoadedImage, Error>? in
                    if current.cancelled {
                        return .failure(CancellationError())
                    }
                    if let result = current.result {
                        return result
                    }
                    current.continuation = continuation
                    return nil
                }
                if let immediate {
                    continuation.resume(with: immediate)
                }
            }
        } onCancel: {
            self.cancel()
        }
    }
}

private struct MacImageDropOverlay: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: RemiTheme.Radius.card)
                .fill(reduceTransparency ? AnyShapeStyle(.background.opacity(0.92)) : AnyShapeStyle(.regularMaterial))
            RoundedRectangle(cornerRadius: RemiTheme.Radius.card)
                .stroke(RemiTheme.Color.accentText, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
            VStack(spacing: RemiTheme.Spacing.xs) {
                Image(systemName: "photo.badge.plus")
                    .font(.largeTitle)
                    .foregroundStyle(RemiTheme.Color.accentText)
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
        coordinator: RemiMacPaneSessionCoordinator,
        allowsDrop: Bool,
        photoPickerPresentationID: Binding<UUID?>,
        filePickerPresentationID: Binding<UUID?>,
        localErrorMessage: Binding<String?>
    ) -> some View {
        modifier(MacImageAttachmentPickerModifier(
            attachment: attachment,
            coordinator: coordinator,
            allowsDrop: allowsDrop,
            photoPickerPresentationID: photoPickerPresentationID,
            filePickerPresentationID: filePickerPresentationID,
            localErrorMessage: localErrorMessage
        ))
    }
}
