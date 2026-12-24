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
    fileprivate let runtime: SessionImageAttachmentRuntime
    fileprivate let recordID: UUID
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

    /// Takes the staged image for one message, or says why no message may go out. The journal records
    /// the possible send before anything is written.
    func claimComposerImage(for key: MachineSessionKey) async -> ComposerImageClaim {
        switch ComposerImage(imageAttachments[key] ?? .idle) {
        case .none: return .none
        case .uploading: return .refused(.imageNotReady)
        case .expired: return .refused(.imageExpired)
        case .failed: return .refused(.imageFailed)
        case .ready: break
        }
        guard let runtime = imageAttachmentRuntimes[key], runtime.goesWithMessage, let recordID = runtime.recordID,
              !runtime.sendClaimed, let slot = runtime.transfer?.connectionSlot else { return .refused(.imageFailed) }
        let artifact = await slot.connection.stagedImageArtifact(authority: slot.authority)
        guard imageAttachmentRuntimes[key] === runtime, !runtime.sendClaimed, let state = imageAttachments[key],
              case .staged(let expiry) = state.phase else { return .refused(.imageNotReady) }
        guard let artifact, holds(runtime.admission) else {
            retireImageAttachments(where: { $0 == key })
            return .refused(.imageExpired)
        }
        do { try resolvedImageStorageHandle().activeOwner().journal.markInsertionPossible(recordID) } catch {
            return .refused(.imageFailed)
        }
        runtime.sendClaimed = true
        imageAttachments[key] = state.with(phase: .sendSubmitting(expiry: expiry))
        return .claimed(ClaimedComposerImage(runtime: runtime, recordID: recordID, artifactID: artifact))
    }

    /// Runs once for every outcome of the message, and so twice when it was queued first.
    func settleComposerImage(_ image: ClaimedComposerImage?, _ settlement: UnifiedComposerController.Settlement) {
        guard let image else { return }
        let key = image.runtime.key
        let journal = try? imageStorageHandle?.activeOwner().journal
        switch settlement {
        case .result(.accepted(.queued, _)):
            guard imageAttachmentRuntimes[key] === image.runtime, let state = imageAttachments[key],
                  let expiry = state.expiresAt else { return }
            imageAttachments[key] = state.with(phase: .sendRequested(expiry: expiry))
        case .result(.accepted):
            try? journal?.confirmInsertion(image.recordID)
            finishComposerImage(image)
        case .result(.refused(let code)):
            // Refused means unwritten, and then the host has given the image back.
            do {
                try journal?.recordInsertionRefusal(image.recordID)
                guard code != .attachmentUnavailable, imageAttachmentRuntimes[key] === image.runtime, journal != nil,
                      let state = imageAttachments[key], let expiry = state.expiresAt, holds(image.runtime.admission)
                else { throw ImageRecoveryLedger.Failure.invalidTransition }
                try journal?.reofferStaged(image.recordID)
                image.runtime.sendClaimed = false
                imageAttachments[key] = state.with(phase: .staged(expiry: expiry))
            } catch {
                image.runtime.sendClaimed = false
                guard imageAttachmentRuntimes[key] === image.runtime, let state = imageAttachments[key] else { return }
                imageAttachments[key] = state.with(phase: .staged(expiry: state.expiresAt ?? ""))
                retireImageAttachments(where: { $0 == key })
            }
        case .result(.uncertain), .lostWhileQueued:
            try? journal?.markInsertionUncertain(image.recordID)
            imageStorageHandle?.acknowledgedUncertainInsertionIDs.insert(image.recordID)
            finishComposerImage(image)
        }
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
    func expireComposerImage(for key: MachineSessionKey) {
        guard let current = imageAttachments[key] else { return }
        switch current.phase {
        case .idle, .cancelled: break
        case .sendSubmitting, .sendRequested: imageAttachments[key] = .idle
        default: imageAttachments[key] = current.with(phase: .expired(message: ComposerCopy.imageExpired))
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
