import Foundation
import Testing
@testable import RemiKit
@testable import RemiUI

/// The controller's rules for outcomes that a real session gives only by chance: every code, a result
/// that does not fit, a late one, and a socket that ends. The results are real frames of the codec.
@MainActor struct UnifiedComposerControllerTests {
    private let session = UUID().uuidString.lowercased()
    private let binding = ComposerBinding(harness: "opencode", harnessSessionID: "ses/One Two")

    @MainActor private final class Log {
        var sent: [ComposerRequest] = []
        var settled: [UnifiedComposerController.Settlement] = []
    }

    private func submit(_ text: String, on controller: UnifiedComposerController, _ log: Log, timeout: Duration = .seconds(5),
                        answer: RemiConnection.ChatSendResult = .handedOff) -> ComposerNotice? {
        controller.submit(text, sessionID: session, binding: binding, timeout: timeout) { request in
            log.sent.append(request)
            return true
        } send: { _ in answer } settled: { log.settled.append($0) }
    }

    private func result(_ outcome: ComposerOutcome, to request: ComposerRequest, session: String? = nil, sequence: UInt32? = nil) throws -> ComposerResult {
        let value = ComposerResult(
            header: WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(), sessionId: session ?? self.session),
            sequence: sequence ?? request.sequence, requestID: request.header.id, outcome: outcome)
        guard case .result(let decoded) = try ComposerFrame.decode(Data(ComposerFrame.result(value).encode().utf8)) else {
            throw WireFrameError.invalid("composer")
        }
        return decoded
    }

    private func until(_ ready: () -> Bool) async throws {
        for _ in 0..<500 where !ready() { try await Task.sleep(for: .milliseconds(10)) }
        #expect(ready())
    }

    @Test(arguments: ComposerRefusal.allCases)
    func everyRefusalFreesTheBoxAndHasItsSentence(_ code: ComposerRefusal) throws {
        let controller = UnifiedComposerController(socket: UUID()), log = Log()
        #expect(submit("one", on: controller, log) == nil)
        controller.receive(try result(.refused(code), to: log.sent[0]), socket: controller.socket)
        #expect(log.settled == [.result(.refused(code))])
        #expect(controller.pendingSessionID == nil)
        #expect((controller.block == nil) == (code != .sequence))
        #expect(!ComposerCopy.sentence(code).isEmpty)
        #expect(!RemiOutgoingState(delivery: .composer(.refused(code))).guidance.isEmpty)
        // The daemon counted the refused request, so the next one has the next sequence.
        if code != .sequence {
            #expect(submit("two", on: controller, log) == nil)
            #expect(log.sent.map(\.sequence) == [1, 2])
        }
    }

    @Test(arguments: ComposerUncertainty.allCases)
    func anUnknownOutcomeStopsThisSocket(_ code: ComposerUncertainty) throws {
        let controller = UnifiedComposerController(socket: UUID()), log = Log()
        #expect(submit("one", on: controller, log) == nil)
        controller.receive(try result(.uncertain(code), to: log.sent[0]), socket: controller.socket)
        #expect(controller.block == .unknown(code))
        #expect(submit("two", on: controller, log) == .refused(.unavailable))
        #expect(log.sent.count == 1)
    }

    @Test func aResultCountsOnlyForItsRequestSessionSequenceAndSocket() throws {
        let controller = UnifiedComposerController(socket: UUID()), log = Log()
        #expect(submit("one", on: controller, log) == nil)
        #expect(submit("two", on: controller, log) == .stillSending)
        let started = try result(.accepted(.started, turnID: "t"), to: log.sent[0])
        controller.receive(started, socket: UUID())
        #expect(log.settled.isEmpty)
        controller.receive(try result(.accepted(.started, turnID: nil), to: log.sent[0], sequence: 2), socket: controller.socket)
        #expect(log.settled == [.result(.uncertain(.deliveryUnknown))])
        controller.receive(started, socket: controller.socket)
        #expect(log.settled.count == 1)
    }

    @Test func aSecondQueuedAnswerSettlesTheMessageAsUnknown() throws {
        let controller = UnifiedComposerController(socket: UUID()), log = Log()
        #expect(submit("one", on: controller, log) == nil)
        let queued = try result(.accepted(.queued, turnID: nil), to: log.sent[0])
        controller.receive(queued, socket: controller.socket)
        #expect(controller.pendingSessionID == nil)
        #expect(submit("two", on: controller, log) == nil)
        controller.receive(queued, socket: controller.socket)
        #expect(log.settled.last == .result(.uncertain(.deliveryUnknown)))
        controller.receive(queued, socket: controller.socket)
        #expect(log.settled.count == 2)
    }

    @Test func aLostSocketSettlesEveryMessageOnce() throws {
        let controller = UnifiedComposerController(socket: UUID()), log = Log()
        #expect(submit("queued", on: controller, log) == nil)
        controller.receive(try result(.accepted(.queued, turnID: nil), to: log.sent[0]), socket: controller.socket)
        #expect(submit("pending", on: controller, log) == nil)
        controller.transportLost()
        controller.transportLost()
        #expect(log.settled.count == 3)
        #expect(log.settled.contains(.lostWhileQueued))
        #expect(log.settled.contains(.result(.uncertain(.deliveryUnknown))))
        #expect(controller.block != nil)
    }

    @Test func noAnswerInTimeIsUnknownAndNoByteWrittenIsNot() async throws {
        let late = UnifiedComposerController(socket: UUID()), lateLog = Log()
        #expect(submit("one", on: late, lateLog, timeout: .milliseconds(60)) == nil)
        try await until { !lateLog.settled.isEmpty }
        #expect(lateLog.settled == [.result(.uncertain(.deliveryUnknown))])

        let unsent = UnifiedComposerController(socket: UUID()), unsentLog = Log()
        #expect(submit("one", on: unsent, unsentLog, answer: .notInvoked) == nil)
        try await until { !unsentLog.settled.isEmpty }
        #expect(unsentLog.settled == [.result(.refused(.unavailable))])
        #expect(unsent.block == nil)
        #expect(submit("one", on: unsent, unsentLog) == nil)
        #expect(unsentLog.sent.map(\.sequence) == [1, 1], "The daemon never saw the first one")
    }

    @Test func aTextOverTheLimitIsNeverSent() {
        let controller = UnifiedComposerController(socket: UUID()), log = Log()
        #expect(submit(String(repeating: "x", count: ComposerFrame.textBytes + 1), on: controller, log) == .tooLong)
        #expect(submit(" \n", on: controller, log) == .refused(.malformed))
        #expect(log.sent.isEmpty)
    }

    @Test func anUnfinishedOrLostImageHoldsTheTextBack() {
        for image in [ComposerImage.uploading(sentBytes: 1, totalBytes: 2), .expired, .failed("No")] {
            #expect(!ComposerPresentation(state: .ready, takesImages: true, image: image).allowsSend("text"))
        }
        #expect(ComposerPresentation(state: .ready, takesImages: true, image: .ready).allowsSend(""))
        #expect(!ComposerPresentation(state: .ready).allowsSend(" "))
        #expect(!ComposerPresentation(state: .ready, promptWaiting: true).allowsSend("text"))
        #expect(!ComposerPresentation(state: .connecting).allowsSend("text"))
    }

    @Test func theOwnersSentencesAreExact() {
        #expect(ComposerCopy.sentence(.tuiBusy) == "There may be unsent text in the terminal. Clear it there, or send a short message there. Your message was not sent.")
        #expect(ComposerCopy.sentence(.busy) == "The agent is working. Your message was not sent.")
        #expect(ComposerCopy.sentence(.shellText) == "A message that starts with ! would run as a shell command. Your message was not sent.")
        #expect(ComposerCopy.sentence(.promptUp) == "Answer the waiting prompt first. Your message was not sent.")
        #expect(ComposerCopy.queued == "Queued. It will be sent when this turn ends.")
        #expect(ComposerCopy.sentence(.partialInput) == "Some text may be in the terminal. Check it before you send again.")
        #expect(ComposerCopy.lostWhileQueued == "Connection lost while queued. Check the session before you send again.")
        #expect(ComposerCopy.imageExpired == "Image expired. Add it again.")
        #expect(ComposerCopy.removeImage == "Remove the image to send the text alone.")
    }

    @Test func aHarnessIsNamedOnce() {
        #expect(HarnessLabel.name("opencode") == "OpenCode")
        #expect(HarnessLabel.name("agy") == "Antigravity")
        #expect(HarnessLabel.name("somebody-elses-agent") == "somebody-elses-a")
        #expect(HarnessLabel.name("a\u{202E}b\nc") == PushDisplayTextProbe.escaped("a\u{202E}b") + "\\u000Ac")
    }

    // MARK: - Clear the computer draft (#2008)

    @MainActor private final class ClearLog {
        var sent: [ComposerClearRequest] = []
        var settled: [(ComposerClearOutcome, Bool)] = []
    }

    private func clearResult(
        _ outcome: ComposerClearOutcome, to request: ComposerClearRequest,
        session: String? = nil, sequence: UInt32? = nil, requestID: String? = nil
    ) throws -> ComposerClearResult {
        let value = ComposerClearResult(
            header: WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(),
                               sessionId: session ?? self.session),
            sequence: sequence ?? request.sequence,
            requestID: requestID ?? request.header.id,
            outcome: outcome)
        guard case .result(let decoded) = try ComposerClearFrame.decode(Data(ComposerClearFrame.result(value).encode().utf8)) else {
            throw WireFrameError.invalid("composer_clear")
        }
        return decoded
    }

    private func startClear(
        on controller: UnifiedComposerController, _ log: ClearLog,
        sessionID: String? = nil, attachmentID: UUID = UUID(), timeout: Duration = .seconds(5),
        answer: RemiConnection.ChatSendResult = .handedOff
    ) -> ComposerClearOutcome? {
        controller.clear(sessionID: sessionID ?? session, attachmentID: attachmentID, binding: binding, timeout: timeout) { submission in
            if answer == .handedOff || answer == .uncertain { _ = submission.permit.claim() }
            await MainActor.run { log.sent.append(submission.request) }
            return answer
        } settled: { outcome, disconnected in
            log.settled.append((outcome, disconnected))
        }
    }

    @Test func clearSentencesAndRetryFlagsMatchWebWordForWord() {
        #expect(ComposerCopy.computerDraft == "There is unsent text at the computer.")
        #expect(ComposerCopy.clearConfirm == "Text typed at the computer will be lost.")
        #expect(ComposerCopy.clearingComputerDraft == "Clearing the message box at the computer.")
        #expect(ComposerCopy.clearAction == "Clear it...")
        #expect(ComposerCopy.clearConfirmAction == "Clear")
        #expect(ComposerCopy.keepAction == "Keep")
        #expect(ComposerCopy.closeAction == "Close")

        let expected: [(ComposerClearOutcome, String?, Bool)] = [
            (.cleared, nil, false),
            (.uncertain, "Check the computer to see whether its message box cleared.", true),
            (.refused(.busy), "Wait until the agent is idle before clearing its message box.", true),
            (.refused(.promptUp), "Answer the waiting prompt before clearing the message box.", true),
            (.refused(.tooSoon), "Wait five seconds after Ctrl-C before trying again.", true),
            (.refused(.notNeeded), "The message box at the computer is already empty.", false),
            (.refused(.unsupported), "This agent does not support clearing its message box remotely.", false),
            (.refused(.unavailable), "The message box at the computer is unavailable.", false),
        ]
        #expect(ComposerClearRefusal.allCases.count == 6)
        for (outcome, sentence, retries) in expected {
            #expect(ComposerCopy.sentence(outcome) == sentence, "\(outcome)")
            let presentation = ComposerClearPresentation(phase: .finished(outcome))
            #expect(presentation.sentence == sentence, "\(outcome)")
            #expect(presentation.canRetry == retries, "\(outcome)")
        }
        #expect(ComposerClearPresentation(phase: .offer).canRetry)
        #expect(!ComposerClearPresentation(phase: .waiting).canRetry)
        // Disconnected uncertain has only Close, never Clear it...
        let disconnectedUncertain = ComposerClearPresentation(phase: .finished(.uncertain), allowsRetry: false)
        #expect(disconnectedUncertain.sentence == ComposerCopy.sentence(.uncertain))
        #expect(!disconnectedUncertain.canRetry)
    }

    @Test func clearUsesItsOwnPerSessionSequenceAndResetsOnNewSocket() async throws {
        let controller = UnifiedComposerController(socket: UUID()), sendLog = Log(), clearLog = ClearLog()
        let otherSession = UUID().uuidString.lowercased()
        // Advance submit sequence first; clear still starts at 1.
        #expect(submit("hello", on: controller, sendLog) == nil)
        controller.receive(try result(.refused(.tuiBusy), to: sendLog.sent[0]), socket: controller.socket)
        #expect(sendLog.sent.map(\.sequence) == [1])

        #expect(startClear(on: controller, clearLog) == nil)
        try await until { clearLog.sent.count == 1 }
        controller.receiveClear(try clearResult(.refused(.busy), to: clearLog.sent[0]), socket: controller.socket)
        #expect(startClear(on: controller, clearLog) == nil)
        try await until { clearLog.sent.count == 2 }
        controller.receiveClear(try clearResult(.cleared, to: clearLog.sent[1]), socket: controller.socket)
        #expect(clearLog.sent.map(\.sequence) == [1, 2])

        // Another session on the same socket starts its own clear sequence at 1.
        #expect(startClear(on: controller, clearLog, sessionID: otherSession) == nil)
        try await until { clearLog.sent.count == 3 }
        #expect(clearLog.sent[2].sequence == 1)
        controller.receiveClear(try clearResult(.cleared, to: clearLog.sent[2], session: otherSession), socket: controller.socket)

        // A new socket starts at 1 again.
        let fresh = UnifiedComposerController(socket: UUID()), freshLog = ClearLog()
        #expect(startClear(on: fresh, freshLog) == nil)
        try await until { freshLog.sent.count == 1 }
        #expect(freshLog.sent[0].sequence == 1)
    }

    @Test func clearResultOfAnotherSocketSessionRequestOrSequenceChangesNothing() async throws {
        let controller = UnifiedComposerController(socket: UUID()), clearLog = ClearLog()
        #expect(startClear(on: controller, clearLog) == nil)
        try await until { clearLog.sent.count == 1 }
        let request = clearLog.sent[0]

        controller.receiveClear(try clearResult(.cleared, to: request), socket: UUID())
        controller.receiveClear(try clearResult(.cleared, to: request, session: UUID().uuidString.lowercased()), socket: controller.socket)
        controller.receiveClear(try clearResult(.cleared, to: request, sequence: 2), socket: controller.socket)
        controller.receiveClear(try clearResult(.cleared, to: request, requestID: UUID().uuidString.lowercased()), socket: controller.socket)
        #expect(clearLog.settled.isEmpty && controller.isClearing(sessionID: session))

        controller.receiveClear(try clearResult(.cleared, to: request), socket: controller.socket)
        #expect(clearLog.settled.count == 1 && clearLog.settled[0].0 == .cleared && !controller.isClearing(sessionID: session))
    }

    @Test func clearExcludesOnlyItsOwnSessionWithoutBlockingSiblingsOrAfterUncertain() async throws {
        let controller = UnifiedComposerController(socket: UUID()), sendLog = Log(), clearLog = ClearLog()
        let otherSession = UUID().uuidString.lowercased()
        #expect(startClear(on: controller, clearLog) == nil)
        try await until { clearLog.sent.count == 1 }
        // Two quick clear requests or a send on the same session while clearing are refused without sending.
        #expect(startClear(on: controller, clearLog) == .refused(.busy))
        #expect(submit("blocked on clearing session", on: controller, sendLog) == .refused(.busy))
        #expect(clearLog.sent.count == 1 && sendLog.sent.isEmpty)

        // Another session on the same controller can both submit and clear while the first session clears.
        #expect(startClear(on: controller, clearLog, sessionID: otherSession) == nil)
        try await until { clearLog.sent.count == 2 }
        controller.receiveClear(try clearResult(.cleared, to: clearLog.sent[1], session: otherSession), socket: controller.socket)
        #expect(controller.submit("sibling sends freely", sessionID: otherSession, binding: binding, timeout: .seconds(5)) { request in
            sendLog.sent.append(request)
            return true
        } send: { _ in .handedOff } settled: { sendLog.settled.append($0) } == nil)
        #expect(sendLog.sent.count == 1)
        controller.receive(try result(.accepted(.started, turnID: "t"), to: sendLog.sent[0], session: otherSession), socket: controller.socket)

        // Lost socket settles the handed-over clear as uncertain without locking out future explicit actions on a new socket.
        controller.transportLost()
        #expect(clearLog.settled.count == 2 && clearLog.settled[1].0 == .uncertain && clearLog.settled[1].1 == true)
        #expect(controller.block == nil)

        // Timeout after hand-over settles as uncertain and does not block the socket.
        let timed = UnifiedComposerController(socket: UUID()), timedLog = ClearLog()
        #expect(startClear(on: timed, timedLog, timeout: .milliseconds(60)) == nil)
        try await until { !timedLog.settled.isEmpty }
        #expect(timedLog.settled[0].0 == .uncertain && timedLog.settled[0].1 == false)
        #expect(timed.block == nil)
        #expect(submit("explicit send after uncertain clear", on: timed, sendLog) == nil)
        #expect(sendLog.sent.count == 2)
        // While a send of this session is open, its own clear is refused, while another session can still clear.
        #expect(startClear(on: timed, timedLog) == .refused(.busy))
        #expect(startClear(on: timed, timedLog, sessionID: otherSession) == nil)
    }

    @Test func clearClaimsPermitAtTimeoutAndAttachmentChange() async throws {
        // 1. Not handed to the socket before timeout: sequence rolls back and outcome is unavailable.
        let beforeTimeout = UnifiedComposerController(socket: UUID()), beforeLog = ClearLog()
        let attachmentID = UUID()
        var capturedAttachmentID: UUID?
        #expect(beforeTimeout.clear(sessionID: session, attachmentID: attachmentID, binding: binding, timeout: .seconds(5)) { submission in
            await MainActor.run {
                capturedAttachmentID = submission.attachmentID
                beforeLog.sent.append(submission.request)
            }
            return .notInvoked
        } settled: { outcome, disconnected in
            beforeLog.settled.append((outcome, disconnected))
        } == nil)
        try await until { beforeLog.settled.count == 1 }
        #expect(capturedAttachmentID == attachmentID)
        #expect(beforeLog.settled[0].0 == .refused(.unavailable) && beforeLog.settled[0].1 == false)
        // Sequence 1 was rolled back, so the next clear uses sequence 1 again.
        #expect(startClear(on: beforeTimeout, beforeLog, answer: .uncertain) == nil)
        try await until { beforeLog.settled.count == 2 }
        #expect(beforeLog.sent.map(\.sequence) == [1, 1])
        #expect(beforeLog.settled[1].0 == .uncertain && beforeLog.settled[1].1 == false)
        // Uncertain consumed sequence 1, so the next clear uses sequence 2.
        #expect(startClear(on: beforeTimeout, beforeLog) == nil)
        try await until { beforeLog.sent.count == 3 }
        #expect(beforeLog.sent.map(\.sequence) == [1, 1, 2])

        // 2. Queued send held past timeout BEFORE permit is claimed: controller claims the permit at timeout,
        // settles unavailable, rolls back sequence 1, and lets the next clear start immediately with seq 1.
        @MainActor final class Hold {
            var resume: CheckedContinuation<RemiConnection.ChatSendResult, Never>?
            var lateClaim: Bool?
        }
        let unclaimed = UnifiedComposerController(socket: UUID()), unclaimedLog = ClearLog(), hold1 = Hold()
        #expect(unclaimed.clear(sessionID: session, attachmentID: attachmentID, binding: binding, timeout: .milliseconds(60)) { submission in
            await MainActor.run { unclaimedLog.sent.append(submission.request) }
            let result = await withCheckedContinuation { continuation in
                Task { @MainActor in hold1.resume = continuation }
            }
            let claimed = submission.permit.claim()
            await MainActor.run { hold1.lateClaim = claimed }
            return result
        } settled: { outcome, disconnected in
            unclaimedLog.settled.append((outcome, disconnected))
        } == nil)
        try await until { hold1.resume != nil && unclaimedLog.settled.count == 1 }
        #expect(unclaimedLog.settled[0].0 == .refused(.unavailable) && unclaimedLog.settled[0].1 == false)
        #expect(!unclaimed.isClearing(sessionID: session))
        // Next clear starts immediately without waiting for the old send call and reuses sequence 1.
        #expect(startClear(on: unclaimed, unclaimedLog) == nil)
        try await until { unclaimedLog.sent.count == 2 }
        #expect(unclaimedLog.sent.map(\.sequence) == [1, 1])
        // When the old send resumes, its permit is already gone and nothing changes for the active clear.
        hold1.resume?.resume(returning: .notInvoked)
        hold1.resume = nil
        try await until { hold1.lateClaim != nil }
        #expect(hold1.lateClaim == false)
        #expect(unclaimed.isClearing(sessionID: session))

        // 3. Queued send held past timeout AFTER permit was already claimed: frame was handed over,
        // so timeout settles uncertain, keeps sequence 1 used, and the next clear starts at once with seq 2.
        let claimed = UnifiedComposerController(socket: UUID()), claimedLog = ClearLog(), hold2 = Hold()
        let startedClaimed = claimed.clear(sessionID: session, attachmentID: attachmentID, binding: binding, timeout: .milliseconds(60)) { submission in
            let tookPermit = submission.permit.claim()
            await MainActor.run {
                hold2.lateClaim = tookPermit
                claimedLog.sent.append(submission.request)
            }
            return await withCheckedContinuation { continuation in
                Task { @MainActor in hold2.resume = continuation }
            }
        } settled: { outcome, disconnected in
            claimedLog.settled.append((outcome, disconnected))
        }
        #expect(startedClaimed == nil)
        try await until { hold2.resume != nil && claimedLog.settled.count == 1 }
        #expect(hold2.lateClaim == true)
        #expect(claimedLog.settled[0].0 == .uncertain && claimedLog.settled[0].1 == false)
        #expect(startClear(on: claimed, claimedLog) == nil)
        try await until { claimedLog.sent.count == 2 }
        #expect(claimedLog.sent.map(\.sequence) == [1, 2])
        hold2.resume?.resume(returning: .handedOff)
        hold2.resume = nil

        // 4. Attachment change before vs after permit claim follows the exact same permit rule.
        let replaced = UnifiedComposerController(socket: UUID()), replacedLog = ClearLog(), hold3 = Hold()
        #expect(replaced.clear(sessionID: session, attachmentID: attachmentID, binding: binding, timeout: .seconds(5)) { submission in
            await MainActor.run { replacedLog.sent.append(submission.request) }
            let result = await withCheckedContinuation { continuation in
                Task { @MainActor in hold3.resume = continuation }
            }
            let claimed = submission.permit.claim()
            await MainActor.run { hold3.lateClaim = claimed }
            return result
        } settled: { outcome, disconnected in
            replacedLog.settled.append((outcome, disconnected))
        } == nil)
        try await until { hold3.resume != nil }
        replaced.disconnectClear(sessionID: session)
        #expect(replacedLog.settled.count == 1)
        #expect(replacedLog.settled[0].0 == .refused(.unavailable) && replacedLog.settled[0].1 == false)
        hold3.resume?.resume(returning: .notInvoked)
        hold3.resume = nil
        try await until { hold3.lateClaim == false }
        // Next clear reuses sequence 1; once its permit is claimed, disconnectClear settles uncertain + disconnected.
        #expect(startClear(on: replaced, replacedLog) == nil)
        try await until { replacedLog.sent.count == 2 }
        #expect(replacedLog.sent.map(\.sequence) == [1, 1])
        replaced.disconnectClear(sessionID: session)
        #expect(replacedLog.settled.count == 2)
        #expect(replacedLog.settled[1].0 == .uncertain && replacedLog.settled[1].1 == true)
    }

    @Test func clearPresentationDisablesSendOnlyWhileWaitingAndReplacesRefusalSentence() {
        let waiting = ComposerPresentation(
            state: .ready, notice: .refused(.tuiBusy), clear: ComposerClearPresentation(phase: .waiting))
        #expect(!waiting.allowsSend("hello"))
        #expect(waiting.sentence == nil)

        for phase in [
            ComposerClearPresentation.Phase.offer,
            .finished(.refused(.busy)),
            .finished(.uncertain),
        ] {
            let box = ComposerPresentation(state: .ready, notice: .refused(.tuiBusy), clear: ComposerClearPresentation(phase: phase))
            #expect(box.allowsSend("hello"), "\(phase)")
            #expect(box.sentence == nil, "\(phase)")
        }

        // Without clear capability, the existing tui_busy sentence stays.
        let fallback = ComposerPresentation(state: .ready, notice: .refused(.tuiBusy))
        #expect(fallback.sentence == ComposerCopy.sentence(.tuiBusy))
        #expect(fallback.allowsSend("hello"))
    }

    @Test func terminalOnlyConnectionNeverSendsComposerClear() async throws {
        let pin = try RelayMachinePin(relayURL: "wss://relay.example.test", machinePublicKey: RelayCrypto.b64(Data(repeating: 7, count: 32)))
        let config = RemiConnectionConfiguration.terminalPictures(
            over: pin, url: try #require(pin.clientURL), clientVersion: "test", clientId: "test", expectedMachineID: nil)
        let connection = RemiConnection(configuration: config, identity: ClientIdentity(), stateHandler: { _ in }, eventHandler: { _ in })
        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: WireTimestamp.string(), sessionId: session)
        let request = ComposerClearRequest(header: header, sequence: 1, binding: binding)
        let frame = try ComposerClearFrame.request(request).encode()
        let submission = UnifiedComposerController.ClearSubmission(
            request: request, frame: frame, attachmentID: UUID(), permit: StructuredChatSendPermit())
        let result = await connection.sendComposerClear(submission, socket: UUID())
        #expect(result == .notInvoked)
    }
}

private enum PushDisplayTextProbe {
    static func escaped(_ text: String) -> String { RemiDisplayText.escape(text) }
}
