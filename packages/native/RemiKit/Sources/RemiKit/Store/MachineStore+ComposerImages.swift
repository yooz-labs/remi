import Foundation

/// What an image upload was admitted on. Every step compares it with what holds now, and the
/// connection compares its own part again before each frame.
enum ImageAdmission: Sendable, Equatable {
    case direct(SecureDirectAdmission)
    case relay(RelayImageAdmission)
}

/// One attached session on one relay channel of an enrolled machine (ADR 0053). Another channel, key,
/// profile or conversation is another admission, so nothing of an upload moves over to it.
struct RelayImageAdmission: Sendable, Equatable {
    let machineID: String
    let sessionID: String
    let endpoint: MachineEndpoint
    let lifetime: UUID
    let generation: UUID
    /// The channel: `UnifiedComposerController.socket`.
    let channel: UUID
    /// The enrolled machine key, from the pin and from the channel's own Hello.
    let machinePublicKey: Data
    let binding: AttachedBinding
}

/// The staged image that one composer request names.
@MainActor
struct ClaimedComposerImage {
    let runtime: SessionImageAttachmentRuntime
    fileprivate let recordID: UUID
    /// The chip as it was before the send.
    fileprivate let staged: ImageAttachmentState
    let artifactID: String
}

enum ComposerImageClaim {
    case none
    case claimed(ClaimedComposerImage)
    case refused(ComposerNotice)
}

/// Images that go out with the message (ADR 0053), on a signed direct and on a relay connection.
///
/// An image belongs to the connection that staged it. Once that is gone, the chip says so and the text
/// stays; nothing is uploaded or sent again by itself. The recovery journal and its rules are the ones
/// of the older path: a send is recorded before it starts, and an unknown outcome keeps that image from
/// going to the same conversation again.
extension MachineStore {
    func holds(_ admission: ImageAdmission) -> Bool {
        switch admission {
        case .direct(let direct): revalidateSecureDirectAdmission(direct) == nil
        case .relay(let relay):
            if case .ready(let route) = imageRoute(machineID: relay.machineID, sessionID: relay.sessionID) {
                route.admission == admission
            } else { false }
        }
    }

    func composerImageRoute(key: MachineSessionKey, machine: MachineState, endpoint: MachineEndpoint,
                            connection: RemiConnection, authorityKey: Data?) -> ImageRouteResult {
        if let reason = paneTransportPolicy.reason(for: endpoint, needs: .imageStaging) { return .blocked(reason) }
        guard let route = currentComposerRoute(endpoint, machine: machine), let attachment = route.attachments[key.sessionID],
              attachment.takesImages else { return .blocked("This session takes no images on this connection.") }
        guard let current = attachment.binding, let conversation = current.harnessSessionID,
              let harness = AttachedHarness(rawValue: current.harness) else {
            return .blocked("This session has not reported its conversation yet. Try again in a moment.")
        }
        let binding = AttachedBinding(harness: harness, harnessSessionId: conversation)
        let admission: ImageAdmission
        let machineKey: Data
        if let pin = endpoint.relayPin {
            guard let key32 = try? RelayCrypto.unb64(pin.machinePublicKey), key32 == authorityKey else {
                return .blocked(SecureDirectIneligibility.keyMismatch.unavailableMessage)
            }
            machineKey = key32
            admission = .relay(RelayImageAdmission(
                machineID: machine.id, sessionID: key.sessionID, endpoint: endpoint, lifetime: machine.pairingLifetime,
                generation: route.connection, channel: route.controller.socket, machinePublicKey: key32, binding: binding))
        } else {
            switch secureDirectAdmission(machineID: machine.id, sessionID: key.sessionID) {
            case .failure(let ineligibility): return .blocked(ineligibility.unavailableMessage)
            case .success(let direct):
                guard direct.machinePublicKey == authorityKey else {
                    return .blocked(SecureDirectIneligibility.keyMismatch.unavailableMessage)
                }
                machineKey = direct.machinePublicKey
                admission = .direct(direct)
            }
        }
        return .ready(ImageRoute(key: key, endpoint: endpoint, generation: route.connection, connection: connection,
                                 binding: binding, admission: admission, machineKey: machineKey, goesWithMessage: true))
    }

    func followAttachedImages() {
        drafts.attachedImage = { [weak self] in self?.attachedImage(for: $0) ?? AttachedImage() }
    }

    func attachedImage(for key: MachineSessionKey) -> AttachedImage {
        let runtime = imageAttachmentRuntimes[key]
        return AttachedImage(state: imageAttachments[key] ?? .idle, uploadID: runtime?.setAside == nil ? runtime?.id : nil)
    }

    /// Takes the image that was on the draft at the tap, or says why no message may go out. One that was
    /// added since stays for the next message. The journal records the possible send before anything is
    /// written.
    func claimComposerImage(of intent: SessionSendIntent) async -> ComposerImageClaim {
        let key = intent.key
        /// Another image, or none, is there by now. The text never goes without the one it was sent with.
        var gone: ComposerImageClaim {
            .refused(ComposerImage(imageAttachments[key] ?? .idle) == .expired ? .imageExpired : .refused(.attachmentUnavailable))
        }
        switch ComposerImage(intent.image.state) {
        case .none: return .none
        case .uploading, .sending: return .refused(.imageNotReady)
        case .expired: return .refused(.imageExpired)
        case .failed: return .refused(.imageFailed)
        case .ready: break
        }
        guard let runtime = imageAttachmentRuntimes[key], runtime.id == intent.image.uploadID, runtime.setAside == nil,
              case .staged? = imageAttachments[key]?.phase else { return gone }
        guard runtime.goesWithMessage, let recordID = runtime.recordID,
              !runtime.sendClaimed, let slot = runtime.transfer?.connectionSlot else { return .refused(.imageFailed) }
        let artifact = await slot.connection.stagedImageArtifact(authority: slot.authority)
        guard imageAttachmentRuntimes[key] === runtime, !runtime.sendClaimed, let state = imageAttachments[key],
              case .staged(let expiry) = state.phase else { return gone }
        guard let artifact, holds(runtime.admission) else {
            retireImageAttachments(where: { $0 == key })
            return .refused(.imageExpired)
        }
        do { try resolvedImageStorageHandle().activeOwner().journal.markInsertionPossible(recordID) } catch {
            return .refused(.imageFailed)
        }
        runtime.sendClaimed = true
        imageAttachments[key] = state.with(phase: .sendSubmitting(expiry: expiry))
        return .claimed(ClaimedComposerImage(runtime: runtime, recordID: recordID, staged: state, artifactID: artifact))
    }

    /// The message was taken, or nobody can say. This runs twice when it was queued first.
    func settleSentComposerImage(_ image: ClaimedComposerImage, _ settlement: UnifiedComposerController.Settlement) {
        let key = image.runtime.key
        let journal = try? imageStorageHandle?.activeOwner().journal
        switch settlement {
        case .result(.accepted(.queued, _)):
            guard imageAttachmentRuntimes[key] === image.runtime, let expiry = image.staged.expiresAt else { return }
            imageAttachments[key] = image.staged.with(phase: .sendRequested(expiry: expiry))
        case .result(.accepted):
            try? journal?.confirmInsertion(image.recordID)
            finishComposerImage(image)
        case .result(.uncertain), .lostWhileQueued:
            try? journal?.markInsertionUncertain(image.recordID)
            imageStorageHandle?.acknowledgedUncertainInsertionIDs.insert(image.recordID)
            finishComposerImage(image)
        case .result(.refused), .deviceKeyUnproven: break
        }
    }

    /// Refused means unwritten, and then the host has given the image back. True when the image can go
    /// out again, on the connection that holds it.
    private func recoverComposerImage(_ image: ClaimedComposerImage, _ notice: ComposerNotice) -> Bool {
        image.runtime.sendClaimed = false
        guard let journal = try? imageStorageHandle?.activeOwner().journal,
              (try? journal.recordInsertionRefusal(image.recordID)) != nil,
              notice != .refused(.attachmentUnavailable), imageAttachmentRuntimes[image.runtime.key] === image.runtime,
              holds(image.runtime.admission),
              let expiry = image.staged.expiresAt.flatMap(WireTimestamp.date(from:)), expiry > Date()
        else { return false }
        return (try? journal.reofferStaged(image.recordID)) != nil
    }

    /// Back onto the draft that it was sent from, or an expired chip in its place.
    func returnComposerImage(
        _ image: ClaimedComposerImage,
        _ notice: ComposerNotice,
        from row: (group: OutgoingGroupID, id: String)? = nil
    ) {
        if recoverComposerImage(image, notice) {
            if let row {
                returnOwnImageToStaged(uploadID: image.runtime.id, groupID: row.group, requestID: row.id)
            }
            offerComposerImage(image.staged, of: image.runtime)
        } else {
            if let row {
                forgetOwnImage(groupID: row.group, requestID: row.id)
            }
            discardStagedOwnImage(uploadID: image.runtime.id)
            dropComposerImage(image)
            showExpiredComposerImage(for: image.runtime.key)
        }
    }

    /// The draft is a newer one. The image leaves it and waits with its message, on the row. Without a
    /// row nothing keeps it.
    func setAsideComposerImage(_ image: ClaimedComposerImage, _ notice: ComposerNotice, for messageID: String?) {
        guard recoverComposerImage(image, notice), let messageID else {
            if let messageID { dropUnsentImage(of: messageID) }
            return dropComposerImage(image)
        }
        imageAttachments[image.runtime.key] = .idle
        image.runtime.setAside = (messageID, image.staged)
        if let expiry = image.staged.expiresAt {
            scheduleExpiryTimer(for: image.runtime.key, runtime: image.runtime, expiresAt: expiry)
        }
    }

    /// Onto the draft again, or an expired chip once the connection that staged it is gone.
    func putBackSetAsideComposerImage(of messageID: String, in groupID: OutgoingGroupID, for key: MachineSessionKey) {
        drafts[key].touch()
        guard let runtime = imageAttachmentRuntimes[key], let kept = runtime.setAside, kept.messageID == messageID,
              holds(runtime.admission) else { return showExpiredComposerImage(for: key) }
        returnOwnImageToStaged(uploadID: runtime.id, groupID: groupID, requestID: messageID)
        offerComposerImage(kept.state, of: runtime)
    }

    /// The row that kept it is gone.
    func dropSetAsideComposerImage(of messageID: String) {
        guard imageAttachmentRuntimes.values.contains(where: { $0.setAside?.messageID == messageID }) else { return }
        let earlier = dismissedImageRelease
        dismissedImageRelease = Task {
            await earlier?.value
            await releaseSetAsideComposerImages { $0 == messageID }
        }
    }

    /// The app holds one staged image at a time, so a new selection anywhere takes the place of one that
    /// waits on a row. That row then says so, and puts back its text and an expired chip.
    func releaseSetAsideComposerImages(where gone: (String) -> Bool = { _ in true }) async {
        for (key, runtime) in imageAttachmentRuntimes {
            guard let messageID = runtime.setAside?.messageID, gone(messageID),
                  imageAttachmentRuntimes[key] === runtime else { continue }
            await cleanupSettledRuntime(for: key, confirmClearPossibleReference: false)
        }
    }

    /// An upload that a row kept is over.
    func noteEndOfSetAsideImage(_ runtime: SessionImageAttachmentRuntime) {
        guard let messageID = runtime.setAside?.messageID else { return }
        runtime.setAside = nil
        dropUnsentImage(of: messageID)
    }

    private func dropUnsentImage(of messageID: String) {
        for group in Array(outgoingByGroup.keys) where outgoingByGroup[group]?.items.contains(where: { $0.id == messageID }) == true {
            outgoingByGroup[group]?.dropUnsentImage(id: messageID)
        }
    }

    private func offerComposerImage(_ staged: ImageAttachmentState, of runtime: SessionImageAttachmentRuntime) {
        runtime.setAside = nil
        imageAttachments[runtime.key] = staged
        if let expiry = staged.expiresAt { scheduleExpiryTimer(for: runtime.key, runtime: runtime, expiresAt: expiry) }
    }

    private func showExpiredComposerImage(for key: MachineSessionKey) {
        imageAttachments[key] = ImageAttachmentState(phase: .expired(message: ComposerCopy.imageExpired), holdsText: true)
    }

    /// Retires what is left of an image that cannot go out again. The draft shows nothing of it.
    private func dropComposerImage(_ image: ClaimedComposerImage) {
        let key = image.runtime.key
        guard imageAttachmentRuntimes[key] === image.runtime else { return }
        imageAttachments[key] = .idle
        retireImageAttachments(where: { $0 == key })
    }

    /// The image went along with its message, whose row now says what is known. The chip goes once the
    /// local record is settled, so that no other image starts in between.
    private func finishComposerImage(_ image: ClaimedComposerImage) {
        let key = image.runtime.key
        guard imageAttachmentRuntimes[key] === image.runtime else { return }
        Task {
            guard self.imageAttachmentRuntimes[key] === image.runtime else { return }
            await self.cleanupSettledRuntime(for: key, confirmClearPossibleReference: true)
            if self.imageAttachmentRuntimes[key] == nil { self.imageAttachments[key] = .idle }
        }
    }

    /// The connection, the route or the conversation of the chip is gone. A chip whose message is
    /// already out has nothing to say.
    func expireComposerImage(for key: MachineSessionKey, of runtime: SessionImageAttachmentRuntime) {
        // One that waits on a row has no chip on the draft.
        guard runtime.setAside == nil else { return noteEndOfSetAsideImage(runtime) }
        guard let current = imageAttachments[key] else { return }
        switch current.phase {
        case .idle, .cancelled: break
        case .sendSubmitting, .sendRequested: imageAttachments[key] = .idle
        default: showExpiredComposerImage(for: key)
        }
    }

    /// An ack or list row changed the attachment: an upload that it no longer covers ends here.
    func retireUnroutedComposerImage(_ key: MachineSessionKey) {
        guard let runtime = imageAttachmentRuntimes[key], runtime.goesWithMessage, !runtime.sendClaimed,
              !holds(runtime.admission) else { return }
        retireImageAttachments(where: { $0 == key })
    }

    /// Records of an earlier run that would keep a new image out. The next selection clears them.
    func captureOrphanedImageRecords(for key: MachineSessionKey) {
        guard isReachedThroughComposer(key), let handle = try? resolvedImageStorageHandle(),
              let owner = try? handle.activeOwner() else { return }
        captureBlockingRecoveryRecords(from: owner, for: key, handle: handle)
    }
}

extension ImageAttachmentState {
    /// The same image in another phase. Nothing of it is ever in a terminal draft on the composer's
    /// path, so clearing it needs no confirmation.
    func with(phase: Phase) -> ImageAttachmentState {
        ImageAttachmentState(phase: phase, mediaType: mediaType, byteLength: byteLength, transformations: transformations)
    }
}
