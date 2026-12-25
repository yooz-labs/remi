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
}

private enum PushDisplayTextProbe {
    static func escaped(_ text: String) -> String { RemiDisplayText.escape(text) }
}
