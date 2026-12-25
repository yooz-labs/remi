import CoreGraphics
import Foundation

/// Local sent-image previews for outgoing composer messages in `MachineStore` (Card I1n).
///
/// Bytes stay in memory only under one 64 MiB app-wide cap (`OwnSentImageStore`), bound strictly
/// to the upload runtime and then to `(OutgoingGroupID, requestID, session, conversation)`.
/// Nothing here touches disk, journals, user defaults, history cache, or logs.
extension MachineStore {
    // MARK: - Public Read & Viewer API

    /// Observable state of a locally sent image for one outgoing row in `session`.
    public func ownImage(presentationID: String, session: MachineSessionKey) -> OwnSentImageState? {
        _ = ownImageRevision
        return ownImages.state(presentationID: presentationID, session: session)
    }

    /// Decoded small preview (<= 640 px long side) for one outgoing row, or nil if not decoded yet.
    public func ownImagePreview(presentationID: String, session: MachineSessionKey) -> CGImage? {
        _ = ownImageRevision
        return ownImages.preview(presentationID: presentationID, session: session)
    }

    /// Starts an off-main-actor strip preview decode (<= 640 px) when Small previews is showing.
    /// Never called in One line mode before a tap.
    public func requestOwnImagePreview(presentationID: String, session: MachineSessionKey) {
        ownImages.requestPreview(presentationID: presentationID, session: session)
    }

    /// Cancels in-flight strip preview decodes on concealment/background/lock while keeping their
    /// budget charged until workers exit.
    public func cancelOwnImageStripDecodes(session: MachineSessionKey? = nil) {
        ownImages.cancelPendingStripDecodes(session: session)
    }

    /// Decodes a bounded viewer surface (<= 2,048 px) off the main actor, charging the 64 MiB cap
    /// before allocating. Returns an explicit outcome for cancellation, budget refusal, or failure.
    public func loadOwnImageForViewer(
        selectionID: UUID = UUID(),
        presentationID: String,
        token: UUID,
        session: MachineSessionKey
    ) async -> OwnSentImageViewerLoadResult {
        await ownImages.loadViewerImage(
            selectionID: selectionID,
            presentationID: presentationID,
            token: token,
            session: session
        )
    }

    /// Releases viewer display state. Pass `forSelectionID` when a view disappears so a superseded
    /// selection never clears a newly opened side-viewer image; omit for global background/lock close.
    public func releaseOwnImageViewerDisplay(forSelectionID selectionID: UUID? = nil) {
        ownImages.releaseViewerDisplay(forSelectionID: selectionID)
    }

    /// Current and peak in-memory byte accounting across encoded bytes, previews, viewer, and in-flight work.
    public var ownImageMemoryStats: OwnSentImageMemoryStats {
        _ = ownImageRevision
        return ownImages.memoryStats
    }

    /// Clears all local sent-image bytes, previews, viewer surfaces, and pending decode work
    /// (for example on app sign-out).
    public func clearLocalSentImages() {
        ownImages.clearAll()
    }

    /// Signs out of the local foreground session state, retiring connections and clearing local sent images.
    public func signOut() {
        stop()
    }

    // MARK: - Store Wiring Helpers

    func offerStagedOwnImage(
        uploadID: UUID,
        key: MachineSessionKey,
        binding: AttachedBinding,
        normalized: RemiImageNormalizer.Result
    ) {
        ownImages.offerStaged(
            uploadID: uploadID,
            key: key,
            binding: binding,
            mediaType: normalized.mediaType,
            data: normalized.data,
            pixelWidth: normalized.pixelWidth,
            pixelHeight: normalized.pixelHeight
        )
    }

    func discardStagedOwnImage(uploadID: UUID) {
        ownImages.discardStaged(uploadID: uploadID)
    }

    @discardableResult
    func bindOwnImage(
        uploadID: UUID,
        groupID: OutgoingGroupID,
        requestID: String,
        presentationID: String,
        key: MachineSessionKey,
        binding: AttachedBinding,
        isImageOnly: Bool
    ) -> Bool {
        ownImages.bindToOutgoing(
            uploadID: uploadID,
            groupID: groupID,
            requestID: requestID,
            presentationID: presentationID,
            key: key,
            binding: binding,
            isImageOnly: isImageOnly
        )
    }

    func returnOwnImageToStaged(uploadID: UUID, groupID: OutgoingGroupID, requestID: String) {
        ownImages.returnToStaged(uploadID: uploadID, groupID: groupID, requestID: requestID)
    }

    func forgetOwnImage(groupID: OutgoingGroupID, requestID: String) {
        ownImages.forget(groupID: groupID, requestID: requestID)
    }

    func forgetOwnImages(groupID: OutgoingGroupID, requestIDs: Set<String>) {
        guard !requestIDs.isEmpty else { return }
        ownImages.forget(groupID: groupID, requestIDs: requestIDs)
    }

    func clearOwnImages(session: MachineSessionKey, keepingBinding: AttachedBinding? = nil) {
        ownImages.clear(session: session, keepingBinding: keepingBinding)
    }

    func currentOwnImageBinding(
        sessionID: String,
        on endpoint: MachineEndpoint,
        machineID: String
    ) -> String? {
        let key = MachineSessionKey(machineID: machineID, sessionID: sessionID)
        guard routeBySession[key] == endpoint else { return nil }
        if let mediaBinding = chatMediaRoutes[endpoint]?.client.binding(for: sessionID)?.harnessSessionId,
           !mediaBinding.isEmpty {
            return mediaBinding
        }
        if let machine = machines.first(where: { $0.id == machineID }),
           let session = machine.sessions.first(where: { $0.sessionId == sessionID }) {
            if let id = session.harnessSessionId, !id.isEmpty { return id }
            if let id = session.claudeSessionId, !id.isEmpty { return id }
        }
        return nil
    }

    func handleOwnImageSessionRotated(
        _ message: SessionRotatedMessage,
        on endpoint: MachineEndpoint,
        machineID: String,
        previousBinding: String?
    ) {
        let key = MachineSessionKey(machineID: machineID, sessionID: message.sessionId)
        guard routeBySession[key] == endpoint else { return }
        let newID = message.newClaudeSessionId.isEmpty ? nil : message.newClaudeSessionId
        let explicitOld = message.oldClaudeSessionId.flatMap { $0.isEmpty ? nil : $0 }
        let effectiveOld: String
        if let explicitOld {
            if let previousBinding, !WireGuards.same(previousBinding, explicitOld) {
                return
            }
            effectiveOld = explicitOld
        } else {
            // When oldClaudeSessionId is omitted, resolve the prior conversation from the current
            // route before rotation so a delayed omitted-ID rotation never erases newer bindings.
            guard let previousBinding else { return }
            if let newID, WireGuards.same(previousBinding, newID) {
                return
            }
            effectiveOld = previousBinding
        }
        ownImages.handleRotation(
            session: key,
            oldConversationID: effectiveOld,
            newConversationID: newID
        )
    }

    func clearOwnImages(machineIDs: Set<String>, profileScopes: Set<OutgoingProfileScope> = []) {
        ownImages.clear(machineIDs: machineIDs, profileScopes: profileScopes)
    }

    func clearOwnImages(onEndpoint endpoint: MachineEndpoint, machineID: String) {
        for key in ownImages.sessionsWithEntries(machineID: machineID)
        where routeBySession[key] == endpoint || endpoint.relayPin != nil {
            ownImages.clear(session: key)
        }
    }
}
