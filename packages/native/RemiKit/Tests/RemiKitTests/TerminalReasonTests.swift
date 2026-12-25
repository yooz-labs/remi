import Foundation
import Testing
@testable import RemiKit

struct TerminalReasonTests {
    @Test(arguments: TerminalReason.allCases)
    func everyReasonHasATitleOneSentenceAndOneAction(_ reason: TerminalReason) {
        let title = reason.title(machine: "Studio"), sentence = reason.sentence(machine: "Studio")
        #expect(!title.isEmpty && !title.hasSuffix(".") && title.count <= 45, "\(title)")
        #expect(sentence.hasSuffix(".") && sentence.count <= 110, "\(sentence)")
        for text in [title, sentence, reason.action.title] {
            #expect(!text.contains("—") && !text.contains("_") && !text.contains("[") && !text.lowercased().contains("wss"),
                    "No config key and no jargon: \(text)")
        }
        // The setting itself is the one thing to copy.
        #expect((reason.action == .copySetting) == (reason == .viewingOff))
        #expect(TerminalReason.setting == "[daemon.panes]\nterminal_view = true")
    }

    @Test func whatNobodyCanNameSaysNoMoreAndOpensChat() {
        #expect(TerminalReason.unavailable.title(machine: "Studio") == "Terminal is not available for this session")
        #expect(TerminalReason.unavailable.action.title == "Open Chat")
        #expect(TerminalReason.busy.title(machine: "Studio") == "Terminal is busy")
    }

    @Test func theSessionsOwnReasonsAreAClosedList() throws {
        func reason(_ value: String?) throws -> TerminalUnavailable? {
            var ack: [String: Any] = ["type": "hello_ack", "id": "i", "timestamp": "t", "serverVersion": "1"]
            ack["terminalUnavailable"] = value
            return try JSONDecoder().decode(HelloAckMessage.self, from: JSONSerialization.data(withJSONObject: ack)).terminalUnavailable
        }
        #expect(try reason("off") == .off && reason("not_captured") == .notCaptured)
        #expect(try reason("no_terminal") == .noTerminal && reason("no_place") == .noPlace)
        #expect(try reason(nil) == nil && reason("a_newer_reason") == nil && reason("Off") == nil)
        #expect(Set(TerminalUnavailable.allCases.map { TerminalReason($0) }).count == TerminalUnavailable.allCases.count)
    }
}
