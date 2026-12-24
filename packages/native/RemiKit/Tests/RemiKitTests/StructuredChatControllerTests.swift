import Foundation
import Testing
@testable import RemiKit

@MainActor
struct StructuredChatControllerTests {
    @MainActor private final class Probe {
        var rows: [StructuredChatRequest] = []
        var frames: [StructuredChatController.Submission] = []
        var outcomes: [StructuredChatOutcome] = []
        var allowTracking = true
        var handoff = true

        func start(_ controller: StructuredChatController, context: StructuredChatController.Context?,
                   content: String = "owned draft", timeout: Duration = .seconds(5)) -> StructuredChatRefusal? {
            controller.submit(content, in: context, timeout: timeout) { request in
                guard self.allowTracking else { return false }
                self.rows.append(request)
                return true
            } send: { submission in
                await self.record(submission)
            } settled: { outcome in
                self.outcomes.append(outcome)
            }
        }

        private func record(_ submission: StructuredChatController.Submission) -> RemiConnection.ChatSendResult {
            frames.append(submission)
            return handoff ? .handedOff : .uncertain
        }
    }

    private func context(_ controller: StructuredChatController, session: String = UUID().uuidString.lowercased(),
                         thread: String = UUID().uuidString.lowercased()) -> StructuredChatController.Context {
        .init(generation: controller.generation, sessionID: session, threadID: thread)
    }

    private func result(_ request: StructuredChatRequest, outcome: StructuredChatOutcome = .refused(.promptUp),
                        requestID: String? = nil, sessionID: String? = nil, sequence: UInt32? = nil) -> StructuredChatResult {
        let header = WireHeader(id: UUID().uuidString.lowercased(), timestamp: request.header.timestamp,
                                sessionId: sessionID ?? request.header.sessionId)
        return .init(header: header, sequence: sequence ?? request.sequence,
                     requestID: requestID ?? request.header.id, outcome: outcome)
    }

    private func wait(_ ready: () -> Bool) async {
        let deadline = ContinuousClock.now.advanced(by: .seconds(2))
        while !ready(), ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(5)) }
        #expect(ready())
    }

    @Test func refusalsKeepDraftAndDoNotConsumeSequence() async throws {
        let controller = StructuredChatController(generation: UUID())
        let probe = Probe()
        let current = context(controller)
        let draft = " \u{FEFF}owned \u{0301} draft  "
        #expect(probe.start(controller, context: nil, content: draft) == .unavailable)
        #expect(probe.start(controller, context: current, content: "\u{FEFF} \t") == .malformed)
        probe.allowTracking = false
        #expect(probe.start(controller, context: current, content: draft) == .unavailable)
        #expect(probe.rows.isEmpty && probe.frames.isEmpty)
        probe.allowTracking = true
        #expect(probe.start(controller, context: current, content: draft) == nil)
        #expect(probe.start(controller, context: context(controller)) == .busy)
        await wait { probe.frames.count == 1 }
        let request = try #require(probe.rows.first)
        #expect(request.sequence == 1)
        #expect(request.content.utf8.elementsEqual(draft.utf8))
        controller.receive(result(request), generation: controller.generation, current: current)
        #expect(probe.outcomes == [.refused(.promptUp)])
    }

    @Test func rebindAndOtherSessionsPreserveWatermarksAndCapacity() async throws {
        let controller = StructuredChatController(generation: UUID())
        let probe = Probe()
        let first = context(controller)
        var committed = 0
        func submit(_ current: StructuredChatController.Context, sequence: UInt32) async throws {
            #expect(probe.start(controller, context: current) == nil)
            committed += 1
            await wait { probe.frames.count == committed }
            let request = try #require(probe.rows.last)
            #expect(request.sequence == sequence)
            controller.receive(result(request), generation: controller.generation, current: current)
        }
        try await submit(first, sequence: 1)
        for _ in 1..<64 { try await submit(context(controller), sequence: 1) }
        #expect(probe.start(controller, context: context(controller)) == .unavailable)
        controller.updateContext(nil, sessionID: first.sessionID)
        let rebound = context(controller, session: first.sessionID)
        try await submit(rebound, sequence: 2)
        #expect(probe.frames.count == 65)
    }

    @Test(arguments: ["send failed", "disconnect", "binding lost", "timeout"])
    func postInvocationLossBlocksTheGeneration(_ loss: String) async throws {
        let controller = StructuredChatController(generation: UUID())
        let probe = Probe()
        let current = context(controller)
        probe.handoff = loss != "send failed"
        #expect(probe.start(controller, context: current, timeout: loss == "timeout" ? .milliseconds(60) : .seconds(5)) == nil)
        await wait { probe.frames.count == 1 }
        if loss == "disconnect" { controller.transportLost(blockIfUsed: false) }
        if loss == "binding lost" { controller.updateContext(nil, sessionID: current.sessionID) }
        await wait { controller.blocked }
        #expect(probe.outcomes == [.uncertain(.deliveryUnknown)])
        let old = try #require(probe.rows.last)
        controller.receive(result(old, outcome: .accepted(method: .start, turnID: current.threadID)),
                           generation: controller.generation, current: current)
        #expect(probe.outcomes == [.uncertain(.deliveryUnknown)])
        #expect(probe.start(controller, context: current) == .unavailable)
        let replacement = StructuredChatController(generation: UUID())
        let fresh = context(replacement, session: current.sessionID)
        #expect(probe.frames.count == 1)
        probe.handoff = true
        #expect(probe.start(replacement, context: fresh, content: "explicit second intent") == nil)
        await wait { probe.frames.count == 2 }
        #expect(probe.rows.last?.sequence == 1)
        #expect(probe.rows.last?.header.id != old.header.id)
        replacement.transportLost(blockIfUsed: false)
    }

    @Test func aLostAttachmentRetiresTheQueuedSocketSendPermit() async throws {
        let controller = StructuredChatController(generation: UUID())
        let probe = Probe()
        let current = context(controller)
        #expect(probe.start(controller, context: current) == nil)
        await wait { probe.frames.count == 1 }
        let queued = try #require(probe.frames.first)
        controller.updateContext(nil, sessionID: current.sessionID)
        #expect(!queued.permit.claim())
        #expect(probe.outcomes == [.uncertain(.deliveryUnknown)])
    }

    @Test func resultRequiresRequestSessionSequenceAndOriginalBinding() async throws {
        for mismatch in ["session", "sequence", "binding"] {
            let controller = StructuredChatController(generation: UUID())
            let current = context(controller)
            let probe = Probe()
            #expect(probe.start(controller, context: current) == nil)
            await wait { probe.frames.count == 1 }
            let request = try #require(probe.rows.last)
            controller.receive(result(request, requestID: UUID().uuidString.lowercased()),
                               generation: controller.generation, current: current)
            controller.receive(result(request), generation: UUID(), current: current)
            #expect(controller.isSubmitting && probe.outcomes.isEmpty)
            let candidate = result(request, sessionID: mismatch == "session" ? UUID().uuidString.lowercased() : nil,
                                   sequence: mismatch == "sequence" ? 2 : nil)
            controller.receive(candidate, generation: controller.generation,
                               current: mismatch == "binding" ? context(controller, session: current.sessionID) : current)
            #expect(controller.blocked)
            #expect(probe.outcomes == [.uncertain(.deliveryUnknown)])
        }
    }

    @Test func strictOutcomesAreRetainedAndOnlyUncertaintyBlocks() async throws {
        let turnID = UUID().uuidString.lowercased()
        let outcomes: [StructuredChatOutcome] = [.accepted(method: .start, turnID: turnID),
            .accepted(method: .steer, turnID: turnID)] + StructuredChatRefusal.allCases.map { .refused($0) }
            + StructuredChatUncertainty.allCases.map { .uncertain($0) }
        for outcome in outcomes {
            let controller = StructuredChatController(generation: UUID())
            let current = context(controller)
            let probe = Probe()
            #expect(probe.start(controller, context: current) == nil)
            await wait { probe.frames.count == 1 }
            let request = try #require(probe.rows.last)
            controller.receive(result(request, outcome: outcome), generation: controller.generation, current: current)
            #expect(probe.outcomes == [outcome])
            if case .uncertain = outcome { #expect(controller.blocked) }
            else { #expect(!controller.blocked) }
        }
    }
}
