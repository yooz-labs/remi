import Dispatch
import Foundation
import Testing
@testable import RemiKit

@Suite struct ImageEffectTicketTests {
    private static func waitForQueuedEffect(_ gate: DispatchSemaphore) -> Bool {
        gate.wait(timeout: .now() + 2) == .success
    }

    @Test func cancellationBeforeQueuedEffectForbidsInvocation() async {
        let ticket = ImageEffectTicket()
        let queued = DispatchSemaphore(value: 0)
        let effect = Task {
            await withCheckedContinuation { continuation in
                DispatchQueue.global(qos: .utility).async {
                    guard Self.waitForQueuedEffect(queued) else {
                        continuation.resume(returning: false)
                        return
                    }
                    continuation.resume(returning: ticket.enter())
                }
            }
        }
        #expect(ticket.retire() == .noEffect)
        queued.signal()
        #expect(await effect.value == false)
        #expect(ticket.retire() == .noEffect)
    }

    @Test func cancellationAfterEntryReportsPossibleEffectAndNeverReplays() {
        let ticket = ImageEffectTicket()
        #expect(ticket.enter())
        #expect(ticket.retire() == .effectPossible)
        #expect(!ticket.enter())
        #expect(ticket.retire() == .effectPossible)
    }

    @Test func duplicateEntryNeverStartsAnotherEffect() {
        let ticket = ImageEffectTicket()
        #expect(ticket.enter())
        #expect(!ticket.enter())
        #expect(ticket.retire() == .effectPossible)
    }
}
