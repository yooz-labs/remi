import Foundation

/// One bounded staging attempt and explicit draft insertion for one prepared record. It cannot
/// open a picker, qualify a route, validate media, or automatically replay an effect. Those
/// remaining boundaries must exist before an image feature may be exposed to the user.
@MainActor
final class ImageTransferOwner {
    enum Failure: Error { case invalidPreparedCopy }
    enum State: Equatable {
        case ready, beginning, unavailable, awaitingAcceptance, awaitingChunk(offset: Int, count: Int)
        case sendingChunk, awaitingChunkAck, readyForComplete, completing, awaitingResult
        case cancelling
        case staged(expiry: String), stagedCleanupPending(expiry: String)
        case inserting(expiry: String), awaitingInsertion(expiry: String)
        /// The host reported a reference write; this does not prove Claude consumed the image.
        case inserted(expiry: String), insertedExpired(expiry: String)
        case insertionRefused(ImageInsertionRefusalCode, expiry: String), insertionUncertain(expiry: String)
        case refused(ImageUploadRefusalCode, remoteCleanupUnconfirmed: Bool)
        case expired, cancelled, notInvokedCleanupPending, uncertain
    }

    let recordID: UUID
    let totalByteLength: Int
    private let installation: ImageInstallationOwner
    private let connection: RemiConnection
    private let beginMessage: ImageUploadBegin
    private let machineKey: Data
    private var authority: ImageBeginAuthority?
    private var ticket: ImageEffectTicket?
    private var reader: ImageSnapshotReader?
    /// Set once the durable partial-possible boundary is recorded for this attempt.
    private var partialMarked = false
    private(set) var state: State = .ready

    init(installation: ImageInstallationOwner, connection: RemiConnection, recordID: UUID,
         begin: ImageUploadBegin, machineKey: Data, now: TimeInterval) throws {
        guard try installation.journal.matchesPreparedCopy(recordID, begin: begin, machineKey: machineKey) else {
            throw Failure.invalidPreparedCopy
        }
        _ = try ImageUploadFlow(begin: begin, now: now)
        self.installation = installation
        self.connection = connection
        self.recordID = recordID
        self.totalByteLength = begin.byteLength
        self.beginMessage = begin
        self.machineKey = machineKey
    }

    /// The caller must have validated media and a stable owned upload reader. The actor's
    /// production authority gate remains closed until those and the secure route are proven.
    func begin() async {
        guard state == .ready else { return }
        state = .beginning
        let operation = ImageEffectTicket()
        ticket = operation
        let authority = await connection.imageBeginAuthority(for: beginMessage, machineKey: machineKey)
        guard state == .beginning else { ticket = nil; return }
        guard let authority else {
            _ = operation.retire()
            ticket = nil
            state = .unavailable
            return
        }
        self.authority = authority
        do {
            guard let digest = WireGuards.decodeBase64URL(beginMessage.digest) else { throw Failure.invalidPreparedCopy }
            reader = try installation.snapshots.openUploadReader(id: recordID, byteCount: beginMessage.byteLength, digest: digest)
            try installation.journal.markPartialPossible(recordID)
            partialMarked = true
        }
        catch {
            reader?.close(); reader = nil
            _ = operation.retire()
            ticket = nil
            state = .notInvokedCleanupPending
            return
        }
        let result = await connection.sendImageBegin(beginMessage, authority: authority, ticket: operation)
        _ = operation.retire()
        ticket = nil
        switch result {
        case .notInvoked:
            reader?.close(); reader = nil
            state = .notInvokedCleanupPending
        case .uncertain:
            reader?.close(); reader = nil
            state = .uncertain
        case .handedOff:
            if state == .cancelled || state == .notInvokedCleanupPending {
                reader?.close(); reader = nil
                state = .uncertain
            } else if state == .beginning {
                state = .awaitingAcceptance
                await refresh()
            }
        }
    }

    /// Queries actor-owned correlation on the original socket. This is a local state read;
    /// it sends nothing and cannot restore a lost connection or stale authority.
    func refresh() async {
        if case .awaitingInsertion = state { await refreshInsertion(); return }
        if case .inserted = state { await refreshInsertion(); return }
        if case .staged = state {
            if let authority, await connection.imageBeginProgress(authority: authority) == .expired {
                state = .expired
            }
            return
        }
        guard state == .awaitingAcceptance || state == .awaitingChunkAck || state == .awaitingResult || state == .cancelling,
              let authority else { return }
        let previous = state
        let progress = await connection.imageBeginProgress(authority: authority)
        guard state == previous else { return }
        switch progress {
        case .waiting: state = .awaitingAcceptance
        case .readyForChunk(let offset, let count, let expiry):
            do {
                try installation.journal.rememberPartialExpiry(recordID, expiry: expiry)
                state = .awaitingChunk(offset: offset, count: count)
            } catch {
                reader?.close(); reader = nil; state = .uncertain
            }
        case .waitingChunkAck: state = .awaitingChunkAck
        case .readyForComplete: state = .readyForComplete
        case .waitingResult: state = .awaitingResult
        case .cancelling: state = .cancelling
        case .cancelled:
            reader?.close(); reader = nil
            state = .cancelled
        case .expired:
            reader?.close(); reader = nil
            state = .expired
        case .staged(let expiry):
            do {
                try installation.journal.markStaged(recordID, expiry: expiry)
                do {
                    try installation.snapshots.clearAfterStaging(id: recordID)
                    state = .staged(expiry: expiry)
                } catch { state = .stagedCleanupPending(expiry: expiry) }
            } catch { state = .uncertain }
        case .refused(let code, let unconfirmed):
            reader?.close(); reader = nil
            state = .refused(code, remoteCleanupUnconfirmed: unconfirmed)
        case .uncertain, nil:
            reader?.close(); reader = nil
            state = .uncertain
        }
    }

    /// Drives the full staging sequence (begin, one-in-flight chunks, complete) on the exact
    /// original socket without busy-polling. Never inserts into draft or sends a turn.
    func stage(onProgress: ((Int, Int) -> Void)? = nil) async {
        await begin()
        while true {
            await refresh()
            switch state {
            case .awaitingChunk(let offset, _):
                onProgress?(offset, totalByteLength)
                await sendNextChunk()
            case .readyForComplete:
                onProgress?(totalByteLength, totalByteLength)
                await complete()
            case .awaitingAcceptance, .awaitingChunkAck, .awaitingResult:
                guard let authority else { return }
                await connection.waitForImageProgressChange(authority: authority, timeout: .milliseconds(250))
            default:
                return
            }
        }
    }

    /// Runs explicit Add to draft and waits for the correlated `image_insert_result` or
    /// the flow's 15-second operation timeout (marking `.insertionUncertain` with zero replay).
    func insertIntoDraft() async {
        await addToDraft()
        while case .awaitingInsertion = state {
            guard let authority else { return }
            await connection.waitForImageProgressChange(authority: authority, timeout: .milliseconds(250))
            await refresh()
        }
    }

    /// Cancels an active upload on the wire (`image_upload_cancel`) when already accepted,
    /// waiting for confirmed `image_upload_cancel_result` or marking `.uncertain`.
    func cancelUpload() async {
        if state == .beginning {
            cancel()
            return
        }
        guard let authority else { cancel(); return }
        if state == .awaitingAcceptance || state == .awaitingChunkAck || state == .readyForComplete ||
            state == .awaitingResult || isAwaitingChunk {
            reader?.close(); reader = nil
            state = .cancelling
            let operation = ImageEffectTicket()
            ticket = operation
            let sent = await connection.sendImageCancel(authority: authority, ticket: operation)
            _ = operation.retire(); ticket = nil
            guard state == .cancelling else { return }
            if sent != .handedOff {
                state = .uncertain
                return
            }
            while state == .cancelling {
                await connection.waitForImageProgressChange(authority: authority, timeout: .milliseconds(250))
                await refresh()
            }
            return
        }
        cancel()
    }

    /// Closes open file readers and retires any in-flight effect on background/lock without replay.
    func retireForLifecycle() {
        reader?.close(); reader = nil
        cancel()
    }

    /// Lightweight connection slot identifier (never retains `ImageInstallationOwner`) so the Store
    /// can drop `ImageTransferOwner` synchronously while releasing the actor's operation slot.
    var connectionSlot: (connection: RemiConnection, authority: ImageBeginAuthority)? {
        guard let authority else { return nil }
        return (connection, authority)
    }

    func releaseSettledConnectionSlot() async {
        guard let authority else { return }
        await connection.clearSettledImageOperation(authority: authority)
    }

    /// Separate explicit action; the journal records possible insertion before socket entry.
    func addToDraft() async {
        guard case .staged(let expiry) = state, let authority else { return }
        do { try installation.journal.markInsertionPossible(recordID) }
        catch { state = .insertionUncertain(expiry: expiry); return }
        state = .inserting(expiry: expiry)
        let operation = ImageEffectTicket()
        ticket = operation
        let result = await connection.sendImageInsertion(authority: authority, ticket: operation)
        _ = operation.retire(); ticket = nil
        guard state == .inserting(expiry: expiry) else { return }
        switch result {
        case .handedOff:
            state = .awaitingInsertion(expiry: expiry)
            await refreshInsertion()
        case .notInvoked, .uncertain:
            recordInsertionUncertainty(expiry: expiry)
        }
    }

    private func refreshInsertion() async {
        if case .inserted(let expiry) = state, let authority {
            let progress = await connection.imageInsertionProgress(authority: authority)
            if case .inserted(_, true) = progress {
                state = .insertedExpired(expiry: expiry)
            }
            return
        }
        guard case .awaitingInsertion(let expiry) = state, let authority else { return }
        let progress = await connection.imageInsertionProgress(authority: authority)
        guard state == .awaitingInsertion(expiry: expiry) else { return }
        switch progress {
        case .waiting: break
        case .inserted(let actualExpiry, let expired):
            guard WireGuards.same(actualExpiry, expiry) else { recordInsertionUncertainty(expiry: expiry); return }
            do {
                try installation.journal.confirmInsertion(recordID)
                state = expired ? .insertedExpired(expiry: expiry) : .inserted(expiry: expiry)
            } catch { state = .insertionUncertain(expiry: expiry) }
        case .refused(let code, let actualExpiry):
            guard WireGuards.same(actualExpiry, expiry) else { recordInsertionUncertainty(expiry: expiry); return }
            do {
                try installation.journal.recordInsertionRefusal(recordID)
                state = .insertionRefused(code, expiry: expiry)
            } catch { state = .insertionUncertain(expiry: expiry) }
        case .uncertain, nil: recordInsertionUncertainty(expiry: expiry)
        }
    }

    private func recordInsertionUncertainty(expiry: String) {
        try? installation.journal.markInsertionUncertain(recordID)
        state = .insertionUncertain(expiry: expiry)
    }

    /// Read and send exactly one chunk; a failed or cancelled phase is never replayed.
    func sendNextChunk() async {
        guard case .awaitingChunk(let offset, let count) = state, let authority, let reader else { return }
        let data: Data
        do { data = try reader.read(offset: offset, count: count) }
        catch { self.reader = nil; state = .uncertain; return }
        state = .sendingChunk
        let operation = ImageEffectTicket()
        ticket = operation
        let result = await connection.sendImageChunk(data, authority: authority, ticket: operation)
        _ = operation.retire(); ticket = nil
        guard state == .sendingChunk else { return }
        switch result {
        case .handedOff:
            state = .awaitingChunkAck
            await refresh()
        case .notInvoked, .uncertain:
            reader.close(); self.reader = nil; state = .uncertain
        }
    }

    /// Hash verification and its durable staging boundary precede the complete effect.
    func complete() async {
        guard state == .readyForComplete, let authority, let reader else { return }
        do {
            try reader.finish()
            self.reader = nil
            try installation.journal.markStagingPossible(recordID)
        } catch {
            reader.close(); self.reader = nil; state = .uncertain; return
        }
        state = .completing
        let operation = ImageEffectTicket()
        ticket = operation
        let result = await connection.sendImageComplete(authority: authority, ticket: operation)
        _ = operation.retire(); ticket = nil
        guard state == .completing else { return }
        switch result {
        case .handedOff:
            state = .awaitingResult
            await refresh()
        case .notInvoked, .uncertain: state = .uncertain
        }
    }

    /// Synchronous retirement prevents a queued begin or cancel from entering after cancellation/lifecycle.
    func cancel() {
        if state == .beginning, let ticket {
            // Before socket entry nothing was sent. Once the partial boundary is durable the
            // record needs local cleanup, so that is the state, not a plain cancellation.
            if ticket.retire() == .noEffect {
                state = partialMarked ? .notInvokedCleanupPending : .cancelled
            } else {
                state = .uncertain
            }
            self.ticket = nil
            reader?.close(); reader = nil
        } else if case .inserting(let expiry) = state, let ticket {
            _ = ticket.retire()
            self.ticket = nil
            recordInsertionUncertainty(expiry: expiry)
        } else if case .awaitingInsertion(let expiry) = state {
            recordInsertionUncertainty(expiry: expiry)
        } else if (state == .sendingChunk || state == .completing), let ticket {
            _ = ticket.retire()
            self.ticket = nil
            reader?.close(); reader = nil
            state = .uncertain
        } else if state == .cancelling {
            // Retire any queued cancel synchronously so it cannot enter the socket after
            // background/lock; if it was already invoked, preserve uncertainty.
            _ = ticket?.retire()
            self.ticket = nil
            reader?.close(); reader = nil
            state = .uncertain
        } else if state == .awaitingAcceptance || state == .awaitingChunkAck || state == .readyForComplete ||
                    state == .awaitingResult || isAwaitingChunk {
            // A cancel frame/receipt is not wired yet; remote partial cleanup is uncertain.
            reader?.close(); reader = nil
            state = .uncertain
        }
    }

    private var isAwaitingChunk: Bool {
        if case .awaitingChunk = state { return true }
        return false
    }
}
