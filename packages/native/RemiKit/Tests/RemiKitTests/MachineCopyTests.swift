import Foundation
import Testing
import RemiUI
@testable import RemiKit

struct MachineCopyTests {
    @Test func theAddressIsOmittedWhenItIsTheName() {
        #expect(RemiMachineRow.subtitleAddress(name: "Studio Mac", address: "192.168.1.9:18765") == "192.168.1.9:18765")
        #expect(RemiMachineRow.subtitleAddress(name: "127.0.0.1:18792", address: "127.0.0.1:18792") == nil)
    }

    @Test func unreachableMessageSpeaksPlainlyAndNamesTheWay() {
        let message = MachineStore.unreachableMessage(layer: "Local network")
        #expect(message.contains("Local network"))
        #expect(!message.lowercased().contains("connection layer"))
        #expect(!message.contains("is unreachable. Check that network"))
        #expect(message.contains("running"))
    }

    @Test func aHubClosingIsExpectedNotAnError() throws {
        func error(_ code: String) throws -> ErrorMessage {
            let json = #"{"type":"error","id":"1","timestamp":"2026-10-22T00:00:00Z","code":"\#(code)","message":"m"}"#
            return try JSONDecoder().decode(ErrorMessage.self, from: Data(json.utf8))
        }
        #expect(MachineStore.isExpectedClosure(try error("CLOSING")))
        #expect(!MachineStore.isExpectedClosure(try error("AUTH_REQUIRED")))
        #expect(!MachineStore.isExpectedClosure(try error("INTERNAL")))
    }

    @Test func notFoundErrorMapsToHumanCopyWithoutExposingSessionID() throws {
        let sessionID = "11111111-1111-1111-1111-111111111111"
        let raw = ErrorMessage(
            type: "error",
            id: "err-1",
            timestamp: "2026-12-13T00:00:00Z",
            code: "NOT_FOUND",
            message: "Transcript for session \(sessionID) not found",
            details: ["sessionId": .string(sessionID)]
        )
        let mapped = MachineStore.displayError(raw)
        #expect(mapped.code == "NOT_FOUND")
        #expect(mapped.message == "This session's history is not available yet.")
        #expect(!mapped.message.contains(sessionID))
        #expect(mapped.details?["sessionId"] == .string(sessionID))

        let subagent = ErrorMessage(
            type: "error",
            id: "err-subagent",
            timestamp: "2026-12-13T00:00:00Z",
            code: "NOT_FOUND",
            message: "Subagent transcript not ready: abc123",
            details: nil
        )
        #expect(MachineStore.displayError(subagent).message == "This session's history is not available yet.")

        let redirect = ErrorMessage(
            type: "error",
            id: "err-redirect",
            timestamp: "2026-12-13T00:00:00Z",
            code: "NOT_FOUND",
            message: "Custom text",
            details: ["currentSessionId": .string(sessionID)]
        )
        #expect(MachineStore.displayError(redirect).message == "This session's history is not available yet.")

        let bulletExpand = ErrorMessage(
            type: "error",
            id: "err-bullet",
            timestamp: "2026-12-13T00:00:00Z",
            code: "NOT_FOUND",
            message: "Session \(sessionID) not found",
            details: nil
        )
        #expect(MachineStore.displayError(bulletExpand) == bulletExpand)

        let other = ErrorMessage(
            type: "error",
            id: "err-2",
            timestamp: "2026-12-13T00:00:00Z",
            code: "LOAD_FAILED",
            message: "Failed to load transcript: EACCES",
            details: nil
        )
        #expect(MachineStore.displayError(other) == other)
    }
}
